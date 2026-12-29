use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Mutex};
use tracing::{info, error};

use crate::net_activity::{Direction, NetEvent, Pending, Protocol};
use crate::provider::Provider;

// ── OAuth2 Provider Configuration ──────────────────────────────────────────

const REDIRECT_URI: &str = "http://localhost:19876/callback";
const CALLBACK_PORT: u16 = 19876;

// Microsoft constants
const MS_AUTH_ENDPOINT: &str = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const MS_TOKEN_ENDPOINT: &str = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const MS_MAILVAULT_CLIENT_ID: &str = "d4e1c192-2c87-4aeb-b2d6-edbb91c577cd";

// Google constants
const GOOGLE_AUTH_ENDPOINT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
pub const GOOGLE_THUNDERBIRD_CLIENT_ID: &str = "406964657835-aq8lmia8j95dhl1a2bvharmfk3t1hgqj.apps.googleusercontent.com";
// Google "installed app" OAuth2 requires client_secret even with PKCE (unlike Microsoft).
// This is Thunderbird's public secret — embedded in source, not confidential by design.
pub const GOOGLE_THUNDERBIRD_CLIENT_SECRET: &str = "kSmqreRr0qwBWJgbf5Y-PjSU";

// MailVault's own Google "Desktop app" client, injected at compile time and
// never committed. Release CI sets both. A new sign-in uses it only when asked
// to (`DEFAULT_NEW_GOOGLE_CLIENT` is Thunderbird's for now); a build without
// them (tests, local dev) cannot offer it at all.
const GOOGLE_OWN_CLIENT_ID: Option<&str> = option_env!("MAILVAULT_GOOGLE_OAUTH_CLIENT_ID");
const GOOGLE_OWN_CLIENT_SECRET: Option<&str> = option_env!("MAILVAULT_GOOGLE_OAUTH_CLIENT_SECRET");

/// A stored access token is refreshed once it has less than this left. Both apps.
pub const REFRESH_MARGIN_MS: i64 = 5 * 60 * 1000;

/// Why [`OAuth2Manager::refresh_token`] failed, as both apps act on it: only `Revoked` needs a
/// new sign-in; the other two are retried.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefreshError {
    /// The provider said no (`invalid_grant`, a client this build cannot pair, an answer with no
    /// token): no retry will change it.
    Revoked,
    /// The provider answered, but not with a token response, or said it is down for now
    /// (`temporarily_unavailable`, `server_error`).
    Transient,
    /// The request never got an answer (offline, DNS, a timeout).
    Network,
}

impl RefreshError {
    /// The class of a `refresh_token` error text. Anything not recognisably unanswered is a
    /// refusal (the daemon's rule since the app's).
    pub fn of(failure: &str) -> RefreshError {
        if failure.starts_with("Refresh request failed") {
            RefreshError::Network
        } else if failure.starts_with("Refresh response parse failed")
            || failure.contains("temporarily_unavailable")
            || failure.contains("server_error")
        {
            RefreshError::Transient
        } else {
            RefreshError::Revoked
        }
    }

    pub fn is_revoked(self) -> bool {
        self == RefreshError::Revoked
    }

    /// The provider's own `invalid_grant` answer to a refresh: the grant itself is expired or
    /// revoked (a password change, the user removed the app, an expired refresh token). Narrower
    /// than [`RefreshError::is_revoked`]: a client this build cannot pair (`invalid_client`,
    /// `unauthorized_client`) or an answer with no token is not one, because the grant may still
    /// be good. Both apps delete the stored tokens of a grant refused this way (CASA 2.2.1/2.2.2).
    pub fn is_invalid_grant(failure: &str) -> bool {
        failure.starts_with("Token refresh failed: \"invalid_grant\"")
    }
}

/// A Google client id with the secret it was issued with. Always a matched pair.
type GoogleClient = (String, String);

fn thunderbird_google_client() -> GoogleClient {
    (GOOGLE_THUNDERBIRD_CLIENT_ID.to_string(), GOOGLE_THUNDERBIRD_CLIENT_SECRET.to_string())
}

/// MailVault's own pair, present only when BOTH halves are non-empty.
fn own_google_pair<'a>(id: Option<&'a str>, secret: Option<&'a str>) -> Option<(&'a str, &'a str)> {
    let id = id.map(str::trim).filter(|s| !s.is_empty())?;
    let secret = secret.map(str::trim).filter(|s| !s.is_empty())?;
    Some((id, secret))
}

fn compiled_google_pair() -> Option<(&'static str, &'static str)> {
    own_google_pair(GOOGLE_OWN_CLIENT_ID, GOOGLE_OWN_CLIENT_SECRET)
}

/// The Google client a NEW sign-in uses when nothing was asked for. Thunderbird's
/// public client, because MailVault's own is still in Google's OAuth
/// verification review (unverified-app screen, 100-user cap). Flips to
/// `GOOGLE_CLIENT_MAILVAULT` once Google approves it: this one line is the
/// whole switch.
pub const DEFAULT_NEW_GOOGLE_CLIENT: &str = GOOGLE_CLIENT_THUNDERBIRD;

/// A new sign-in's preference value for Thunderbird's client.
pub const GOOGLE_CLIENT_THUNDERBIRD: &str = "thunderbird";
/// A new sign-in's preference value for MailVault's own client.
pub const GOOGLE_CLIENT_MAILVAULT: &str = "mailvault";

/// What a refused "mailvault" preference says. The `E_` code is what the app
/// maps to its catalog text.
pub const OWN_GOOGLE_CLIENT_UNAVAILABLE: &str =
    "E_GOOGLE_OWN_CLIENT_UNAVAILABLE: This build of MailVault does not include its own Google sign-in.";

/// The client for a NEW Google sign-in (Add Account, Reconnect), from the
/// caller's preference (`"thunderbird"` or `"mailvault"`).
///
/// - `"mailvault"` is MailVault's own client, or an error when this build does
///   not include it. It never falls back to Thunderbird silently: the user
///   asked for a specific app.
/// - `"thunderbird"` and any unknown value are Thunderbird's.
/// - No preference is `DEFAULT_NEW_GOOGLE_CLIENT`. Nobody chose that, so if the
///   default is ever MailVault's and a build lacks it, Thunderbird's is used.
fn google_client_for_new_sign_in(preference: Option<&str>, compiled: Option<(&str, &str)>) -> Result<GoogleClient, String> {
    let own = |pair: (&str, &str)| (pair.0.to_string(), pair.1.to_string());
    match preference.map(str::trim).filter(|s| !s.is_empty()) {
        Some(GOOGLE_CLIENT_MAILVAULT) => compiled.map(own).ok_or_else(|| OWN_GOOGLE_CLIENT_UNAVAILABLE.to_string()),
        Some(_) => Ok(thunderbird_google_client()),
        None if DEFAULT_NEW_GOOGLE_CLIENT == GOOGLE_CLIENT_MAILVAULT => {
            Ok(compiled.map(own).unwrap_or_else(thunderbird_google_client))
        }
        None => Ok(thunderbird_google_client()),
    }
}

/// Whether this build includes MailVault's own Google client, i.e. whether a
/// new sign-in can be pointed at it. For the UI.
pub fn own_google_client_available() -> bool {
    compiled_google_pair().is_some()
}

/// MailVault's own Google client id when this build includes it. Public (it
/// is in every auth URL), so the UI can tell which client an account's stamp
/// names. The secret never leaves this module.
pub fn own_google_client_id() -> Option<&'static str> {
    compiled_google_pair().map(|(id, _)| id)
}

/// The preference that signs an existing Google account in again through the
/// app it already uses, from its recorded client id. Signing in again never
/// moves an account between apps. `None` (the default) when that app is ours
/// and this build lacks it.
pub fn google_client_to_keep(stamp: Option<&str>) -> Option<&'static str> {
    google_client_to_keep_with(stamp, compiled_google_pair())
}

fn google_client_to_keep_with(stamp: Option<&str>, compiled: Option<(&str, &str)>) -> Option<&'static str> {
    match stamp.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some(GOOGLE_THUNDERBIRD_CLIENT_ID) => Some(GOOGLE_CLIENT_THUNDERBIRD),
        Some(_) => compiled.map(|_| GOOGLE_CLIENT_MAILVAULT),
    }
}

/// The client that issued an existing grant, from the id an account (or a
/// pending flow) recorded. A refresh token or auth code only works with the
/// client that issued it, so this never falls back to another client: an id
/// this build cannot pair with a secret is an error, not a guess that would
/// surface later as a confusing `invalid_grant`.
fn google_client_for_stamp(stamp: Option<&str>, compiled: Option<(&str, &str)>) -> Result<GoogleClient, String> {
    // No stamp: an account from before per-account clients, i.e. Thunderbird.
    let Some(stamp) = stamp.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(thunderbird_google_client());
    };
    if stamp == GOOGLE_THUNDERBIRD_CLIENT_ID {
        return Ok(thunderbird_google_client());
    }
    match compiled {
        Some((id, secret)) if stamp == id => Ok((id.to_string(), secret.to_string())),
        _ => Err(format!(
            "This Google account was connected with a Google client this build does not include ({}). Reconnect the account to fix it.",
            stamp
        )),
    }
}

/// Which Google client a flow runs with.
enum GoogleClientChoice<'a> {
    /// A fresh sign-in, with the caller's preference (`None` = the default).
    NewSignIn(Option<&'a str>),
    /// A grant already issued: the id recorded for it (`None` = legacy).
    Issued(Option<&'a str>),
}


struct ProviderConfig {
    auth_endpoint: String,
    token_endpoint: String,
    client_id: String,
    client_secret: Option<String>,
    scopes: String,
    /// Extra query params for the auth URL (e.g. access_type=offline for Google)
    extra_auth_params: Vec<(&'static str, String)>,
}

/// Test-only token-endpoint override, same shape and safety rule as
/// `mailvault_core::graph`'s `MAILVAULT_GRAPH_BASE` (Task 5.6 precedent): a
/// bearer-token exchange must never go anywhere but the real provider or a
/// loopback address on this machine, so the override is honoured only for a
/// plain-http loopback URL, and only in debug builds — a shipped binary
/// ignores it. Added for Task 5.7's daemon RPC tests, which must hit a fake
/// provider response, never live Microsoft/Google.
#[cfg(debug_assertions)]
fn token_endpoint_override(env_var: &str) -> Option<String> {
    std::env::var(env_var).ok()
}

#[cfg(not(debug_assertions))]
fn token_endpoint_override(_env_var: &str) -> Option<String> {
    None
}

fn resolve_token_endpoint(default: &str, env_var: &str) -> String {
    let raw = token_endpoint_override(env_var);
    let Some(raw) = raw.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return default.to_string();
    };
    if is_loopback_http(raw) {
        raw.to_string()
    } else {
        default.to_string()
    }
}

/// A plain-http URL on this machine, with no credentials in it: the only
/// kind of token endpoint a test override may name.
fn is_loopback_http(raw: &str) -> bool {
    reqwest::Url::parse(raw).ok().is_some_and(|url| {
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
    })
}

fn get_provider_config(provider: &str, google: GoogleClientChoice<'_>) -> Result<ProviderConfig, String> {
    get_provider_config_with(provider, google, compiled_google_pair())
}

/// `get_provider_config` with the compiled-in pair passed in, so tests do not
/// depend on the build environment.
fn get_provider_config_with(
    provider: &str,
    google: GoogleClientChoice<'_>,
    compiled: Option<(&str, &str)>,
) -> Result<ProviderConfig, String> {
    match Provider::from_tag(provider) {
        Some(Provider::Microsoft) => {
            let client_id = std::env::var("MAILVAULT_MS_CLIENT_ID")
                .ok()
                .filter(|s| !s.is_empty() && s != "undefined")
                .unwrap_or_else(|| MS_MAILVAULT_CLIENT_ID.to_string());
            // Microsoft OAuth2 uses PKCE public client flow — never send client_secret.
            // Azure AD returns AADSTS7000215 if a secret is sent to a public client app.
            let client_secret: Option<String> = None;

            Ok(ProviderConfig {
                auth_endpoint: MS_AUTH_ENDPOINT.to_string(),
                token_endpoint: resolve_token_endpoint(MS_TOKEN_ENDPOINT, "MAILVAULT_MS_TOKEN_ENDPOINT"),
                client_id,
                client_secret,
                scopes: [
                    "offline_access",
                    "https://outlook.office.com/IMAP.AccessAsUser.All",
                    "https://outlook.office.com/SMTP.Send",
                ].join(" "),
                extra_auth_params: vec![
                    ("response_mode", "query".to_string()),
                ],
            })
        }
        Some(Provider::Google) => {
            let (client_id, client_secret) = match google {
                GoogleClientChoice::NewSignIn(preference) => google_client_for_new_sign_in(preference, compiled)?,
                GoogleClientChoice::Issued(stamp) => google_client_for_stamp(stamp, compiled)?,
            };

            Ok(ProviderConfig {
                auth_endpoint: GOOGLE_AUTH_ENDPOINT.to_string(),
                token_endpoint: resolve_token_endpoint(GOOGLE_TOKEN_ENDPOINT, "MAILVAULT_GOOGLE_TOKEN_ENDPOINT"),
                client_id,
                client_secret: Some(client_secret),
                scopes: "https://mail.google.com/".to_string(),
                extra_auth_params: vec![
                    ("access_type", "offline".to_string()),
                    ("prompt", "consent".to_string()),
                ],
            })
        }
        _ => Err(format!("Unknown OAuth2 provider: {}", provider)),
    }
}

// ── PKCE helpers ────────────────────────────────────────────────────────────

fn generate_code_verifier() -> String {
    use rand::Rng;
    let bytes: Vec<u8> = (0..32).map(|_| rand::rng().random::<u8>()).collect();
    base64_url_encode(&bytes)
}

fn generate_code_challenge(verifier: &str) -> String {
    let hash = Sha256::digest(verifier.as_bytes());
    base64_url_encode(&hash)
}

fn base64_url_encode(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn url_encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

/// Minimal HTML-body escape for text pulled out of the callback query string.
/// Not a general-purpose sanitizer — used only on the small OAuth error page,
/// where the text is placed in element content (never in an attribute or URL).
fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

// ── Response types ──────────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct AuthUrlResponse {
    pub success: bool,
    #[serde(rename = "authUrl")]
    pub auth_url: String,
    pub state: String,
}

#[derive(Serialize)]
pub struct TokenResponse {
    pub success: bool,
    #[serde(rename = "accessToken")]
    pub access_token: String,
    #[serde(rename = "refreshToken")]
    pub refresh_token: Option<String>,
    #[serde(rename = "expiresAt")]
    pub expires_at: u64,
    /// The `email` (or `preferred_username`) claim of the id_token, when the
    /// provider returned one (Google, once `openid email` is requested).
    /// `None` for a flow that never asked for an id_token (Microsoft today).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// The OAuth client the tokens were issued to (or, on a refresh, sent
    /// with). The caller records it on the account: a refresh token only
    /// works with the client that issued it.
    #[serde(rename = "clientId")]
    pub client_id: String,
}

/// Decode the `email` (falling back to `preferred_username`) claim out of an
/// id_token's payload segment, with no signature check — the token came
/// straight from the provider's token endpoint over TLS in `exchange_code`,
/// never from an untrusted party, so verifying it again buys nothing here.
/// This is a UX typo guard, not an auth boundary: IMAP still authenticates
/// with the access token regardless of what this returns.
pub fn id_token_email(id_token: &str) -> Option<String> {
    let payload_b64 = id_token.split('.').nth(1)?;
    let payload_bytes = {
        use base64::Engine;
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(payload_b64.trim_end_matches('='))
            .ok()?
    };
    let claims: serde_json::Value = serde_json::from_slice(&payload_bytes).ok()?;
    claims["email"]
        .as_str()
        .or_else(|| claims["preferred_username"].as_str())
        .map(str::to_string)
}

// ── OAuth2 Manager ──────────────────────────────────────────────────────────

type SenderMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<String, String>>>>>;

struct PendingOAuth {
    code_verifier: String,
    provider: String,
    /// The client id the auth URL was built with. The auth code is bound to
    /// it, so the exchange uses this client (and its matched secret), never
    /// whatever the default has become since.
    client_id: String,
    custom_client_id: Option<String>,
    tenant_id: Option<String>,
    code_rx: Option<oneshot::Receiver<Result<String, String>>>,
}

/// Apply per-account overrides (custom client ID and tenant ID) to a provider config.
fn apply_overrides(config: &mut ProviderConfig, custom_client_id: Option<&str>, tenant_id: Option<&str>) {
    if let Some(cid) = custom_client_id {
        if !cid.is_empty() {
            config.client_id = cid.to_string();
        }
    }
    if let Some(tid) = tenant_id {
        if !tid.is_empty() {
            config.auth_endpoint = config.auth_endpoint.replace("/common/", &format!("/{}/", tid));
            config.token_endpoint = config.token_endpoint.replace("/common/", &format!("/{}/", tid));
        }
    }
}

/// The config a flow runs with once a grant exists: the client that issued it
/// (`issued_client_id`; `None` = legacy Google), then per-account overrides.
/// Used by the code exchange (the id stored with the pending flow) and the
/// refresh (the id stamped on the account).
fn issued_flow_config(
    provider: &str,
    issued_client_id: Option<&str>,
    custom_client_id: Option<&str>,
    tenant_id: Option<&str>,
    compiled: Option<(&str, &str)>,
) -> Result<ProviderConfig, String> {
    // A custom client id replaces the id outright (Microsoft only in the UI),
    // so there is no issued Google client to match.
    let google = if custom_client_id.is_some_and(|c| !c.is_empty()) {
        GoogleClientChoice::NewSignIn(None)
    } else {
        GoogleClientChoice::Issued(issued_client_id)
    };
    let mut config = get_provider_config_with(provider, google, compiled)?;
    apply_overrides(&mut config, custom_client_id, tenant_id);
    Ok(config)
}

pub struct OAuth2Manager {
    pending: Arc<Mutex<HashMap<String, PendingOAuth>>>,
    callback_running: Arc<Mutex<bool>>,
    /// The accept loop's task, so [`OAuth2Manager::shutdown_callback_server`]
    /// can end it and free the port. Desktop never shuts it down.
    callback_task: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    senders: SenderMap,
    /// Debug builds only: a loopback token endpoint this manager posts to
    /// instead of the provider's, set by a test for its own manager (the env
    /// overrides are process-wide). A release build has no such field.
    #[cfg(debug_assertions)]
    token_endpoint: std::sync::Mutex<Option<String>>,
}

impl OAuth2Manager {
    pub fn new() -> Self {
        Self {
            pending: Arc::new(Mutex::new(HashMap::new())),
            callback_running: Arc::new(Mutex::new(false)),
            callback_task: Arc::new(Mutex::new(None)),
            senders: Arc::new(Mutex::new(HashMap::new())),
            #[cfg(debug_assertions)]
            token_endpoint: std::sync::Mutex::new(None),
        }
    }

    /// Debug builds only: post this manager's token requests to `origin`, a
    /// loopback http URL (anything else is ignored). Tests only.
    #[cfg(debug_assertions)]
    #[doc(hidden)]
    pub fn set_token_endpoint_for_tests(&self, origin: Option<String>) {
        *self.token_endpoint.lock().unwrap_or_else(|e| e.into_inner()) = origin.filter(|o| is_loopback_http(o));
    }

    /// The endpoint to post to: the provider's, or a test's in a debug build.
    fn token_endpoint(&self, provider: String) -> String {
        #[cfg(debug_assertions)]
        if let Some(origin) = self.token_endpoint.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            return origin;
        }
        provider
    }

    pub async fn generate_auth_url(
        &self,
        login_hint: Option<String>,
        provider: Option<String>,
        custom_client_id: Option<String>,
        tenant_id: Option<String>,
        use_graph: bool,
        google_client: Option<&str>,
    ) -> Result<AuthUrlResponse, String> {
        self.generate_auth_url_scoped(login_hint, provider, custom_client_id, tenant_id, use_graph, google_client, None).await
    }

    /// [`OAuth2Manager::generate_auth_url`] asking for `extra_scope` (space
    /// separated) beside the provider's scopes. The mobile engine asks for
    /// Microsoft's `User.Read`, so Graph `/me` can name the signed-in address;
    /// the refresh keeps asking for the provider's scopes only (a subset of
    /// the grant, which the token endpoint accepts).
    #[allow(clippy::too_many_arguments)]
    pub async fn generate_auth_url_scoped(
        &self,
        login_hint: Option<String>,
        provider: Option<String>,
        custom_client_id: Option<String>,
        tenant_id: Option<String>,
        use_graph: bool,
        google_client: Option<&str>,
        extra_scope: Option<&str>,
    ) -> Result<AuthUrlResponse, String> {
        let provider_name = provider.as_deref().unwrap_or("microsoft");
        // Chosen once here (`google_client`: "thunderbird" or "mailvault",
        // Google only); the exchange reuses the id stored below.
        let mut config = get_provider_config(provider_name, GoogleClientChoice::NewSignIn(google_client))?;
        apply_overrides(&mut config, custom_client_id.as_deref(), tenant_id.as_deref());

        // For personal Microsoft accounts, request Graph API scopes instead of IMAP scopes
        let parsed = Provider::from_tag(provider_name);
        if use_graph && parsed == Some(Provider::Microsoft) {
            config.scopes = "offline_access Mail.ReadWrite Mail.Send".to_string();
        }

        // Google only: ask for the `email` claim on the id_token so the
        // caller can catch a typo'd address (Track B, Q3). Added only to the
        // auth-URL scope, never to `get_provider_config`'s shared `scopes` —
        // `refresh_token` reuses that value, and every Google account
        // authorized before this change was granted without openid/email;
        // widening the refresh request risks `invalid_scope` for all of them.
        if parsed == Some(Provider::Google) {
            config.scopes = format!("{} openid email", config.scopes);
        }
        if let Some(extra) = extra_scope.map(str::trim).filter(|e| !e.is_empty()) {
            config.scopes = format!("{} {}", config.scopes, extra);
        }

        let code_verifier = generate_code_verifier();
        let code_challenge = generate_code_challenge(&code_verifier);

        use rand::Rng;
        let state_bytes: Vec<u8> = (0..16).map(|_| rand::rng().random::<u8>()).collect();
        let state = hex_encode(&state_bytes);

        // Ensure callback server is running
        self.ensure_callback_server().await;

        let (tx, rx) = oneshot::channel();

        self.pending.lock().await.insert(
            state.clone(),
            PendingOAuth {
                code_verifier,
                provider: provider_name.to_string(),
                client_id: config.client_id.clone(),
                custom_client_id,
                tenant_id,
                code_rx: Some(rx),
            },
        );

        // Store sender where callback server can find it
        self.senders.lock().await.insert(state.clone(), tx);

        // Timeout cleanup
        let pending = Arc::clone(&self.pending);
        let senders = Arc::clone(&self.senders);
        let state_clone = state.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(300)).await;
            pending.lock().await.remove(&state_clone);
            if let Some(tx) = senders.lock().await.remove(&state_clone) {
                let _ = tx.send(Err("OAuth flow timed out".to_string()));
            }
        });

        let mut params = vec![
            ("client_id", config.client_id.as_str()),
            ("response_type", "code"),
            ("redirect_uri", REDIRECT_URI),
            ("scope", &config.scopes),
            ("state", &state),
            ("code_challenge", &code_challenge),
            ("code_challenge_method", "S256"),
        ];

        let hint_str;
        if let Some(ref hint) = login_hint {
            hint_str = hint.clone();
            params.push(("login_hint", &hint_str));
        }

        // Add provider-specific params (e.g. access_type=offline for Google)
        let extra_refs: Vec<(&str, &str)> = config.extra_auth_params
            .iter()
            .map(|(k, v)| (*k, v.as_str()))
            .collect();
        for (k, v) in &extra_refs {
            params.push((k, v));
        }

        let query = params
            .iter()
            .map(|(k, v)| format!("{}={}", k, url_encode(v)))
            .collect::<Vec<_>>()
            .join("&");

        let auth_url = format!("{}?{}", config.auth_endpoint, query);

        Ok(AuthUrlResponse {
            success: true,
            auth_url,
            state,
        })
    }

    pub async fn exchange_code(&self, state: &str) -> Result<TokenResponse, String> {
        let mut pending = self.pending.lock().await;
        let flow = pending
            .get_mut(state)
            .ok_or_else(|| "No pending OAuth flow for this state".to_string())?;

        let rx = flow
            .code_rx
            .take()
            .ok_or_else(|| "OAuth code already consumed".to_string())?;

        let code_verifier = flow.code_verifier.clone();
        let provider_name = flow.provider.clone();
        let client_id = flow.client_id.clone();
        let custom_client_id = flow.custom_client_id.clone();
        let tenant_id = flow.tenant_id.clone();
        drop(pending);

        // Wait for the authorization code from callback server
        let code = rx
            .await
            .map_err(|_| "OAuth callback channel dropped".to_string())?
            .map_err(|e| format!("OAuth callback error: {}", e))?;

        let config = issued_flow_config(
            &provider_name,
            Some(&client_id),
            custom_client_id.as_deref(),
            tenant_id.as_deref(),
            compiled_google_pair(),
        )?;
        let used_client_id = config.client_id.clone();

        let mut params = vec![
            ("client_id".to_string(), config.client_id),
            ("grant_type".to_string(), "authorization_code".to_string()),
            ("code".to_string(), code),
            ("redirect_uri".to_string(), REDIRECT_URI.to_string()),
            ("code_verifier".to_string(), code_verifier),
        ];

        if let Some(secret) = config.client_secret {
            params.push(("client_secret".to_string(), secret));
        }

        info!("[OAuth2] Exchanging code for tokens ({})...", provider_name);

        // Bounded so a slow token endpoint fails the account setup or
        // refresh instead of hanging it (Track B: Google add-account timeout).
        let client = crate::net_activity::http_client("sign-in", Some(Duration::from_secs(30)));
        let resp = client
            .send(client.post(self.token_endpoint(config.token_endpoint)).form(&params))
            .await
            .map_err(|e| format!("Token request failed: {}", e))?;

        let data: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("Token response parse failed: {}", e))?;

        if let Some(err) = data.get("error") {
            let desc = data
                .get("error_description")
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown error");
            return Err(format!("Token error: {} — {}", err, desc));
        }

        let access_token = data["access_token"]
            .as_str()
            .ok_or("No access_token in response")?
            .to_string();
        // What the provider granted, not what was asked: a sign-in that later
        // fails over IMAP or Graph is a missing scope or a server refusal.
        info!("[OAuth2] Granted scopes ({}): {}", provider_name, data["scope"].as_str().unwrap_or("(none listed)"));
        let refresh_token = data["refresh_token"].as_str().map(|s| s.to_string());
        let email = data["id_token"].as_str().and_then(id_token_email);
        let expires_in = data["expires_in"].as_u64().unwrap_or(3600);
        let expires_at = crate::clock::now_ms_u64()
            + (expires_in * 1000);

        self.pending.lock().await.remove(state);

        Ok(TokenResponse {
            success: true,
            access_token,
            refresh_token,
            expires_at,
            email,
            client_id: used_client_id,
        })
    }

    pub async fn refresh_token(
        &self,
        refresh_token: &str,
        provider: Option<String>,
        custom_client_id: Option<String>,
        tenant_id: Option<String>,
        use_graph: bool,
        client_id: Option<String>,
    ) -> Result<TokenResponse, String> {
        let provider_name = provider.as_deref().unwrap_or("microsoft");
        // `client_id` is the Google client recorded on the account when its
        // refresh token was issued; Microsoft has one client and ignores it.
        let mut config = issued_flow_config(
            provider_name,
            client_id.as_deref(),
            custom_client_id.as_deref(),
            tenant_id.as_deref(),
            compiled_google_pair(),
        )?;
        let used_client_id = config.client_id.clone();

        // Graph accounts were authorized with Graph scopes — must refresh with the same scopes
        if use_graph && Provider::from_tag(provider_name) == Some(Provider::Microsoft) {
            config.scopes = "offline_access Mail.ReadWrite Mail.Send".to_string();
        }

        let mut params = vec![
            ("client_id".to_string(), config.client_id),
            ("grant_type".to_string(), "refresh_token".to_string()),
            ("refresh_token".to_string(), refresh_token.to_string()),
            ("scope".to_string(), config.scopes),
        ];

        if let Some(secret) = config.client_secret {
            params.push(("client_secret".to_string(), secret));
        }

        // Bounded so a slow token endpoint fails the account setup or
        // refresh instead of hanging it (Track B: Google add-account timeout).
        let client = crate::net_activity::http_client("sign-in", Some(Duration::from_secs(30)));
        let resp = client
            .send(client.post(self.token_endpoint(config.token_endpoint)).form(&params))
            .await
            // With its causes: "error sending request" alone says nothing of
            // why, and the causes are what the network gate recognises.
            .map_err(|e| format!("Refresh request failed: {}", crate::net_activity::error_chain(&e)))?;

        let data: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("Refresh response parse failed: {}", e))?;

        if let Some(err) = data.get("error") {
            let desc = data
                .get("error_description")
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown error");
            return Err(format!("Token refresh failed: {} — {}", err, desc));
        }

        let access_token = data["access_token"]
            .as_str()
            .ok_or("No access_token in refresh response")?
            .to_string();
        let new_refresh = data["refresh_token"]
            .as_str()
            .map(|s| s.to_string())
            .or_else(|| Some(refresh_token.to_string()));
        let expires_in = data["expires_in"].as_u64().unwrap_or(3600);
        let expires_at = crate::clock::now_ms_u64()
            + (expires_in * 1000);

        Ok(TokenResponse {
            success: true,
            access_token,
            refresh_token: new_refresh,
            expires_at,
            email: None,
            client_id: used_client_id,
        })
    }

    /// Hand `code` to the flow waiting on `state`, as the callback server does
    /// when the browser returns. Lets a daemon test drive `exchange_code`
    /// without a browser or the loopback port.
    #[cfg(debug_assertions)]
    #[doc(hidden)]
    pub async fn deliver_code_for_tests(&self, state: &str, code: &str) -> bool {
        match self.senders.lock().await.remove(state) {
            Some(tx) => tx.send(Ok(code.to_string())).is_ok(),
            None => false,
        }
    }

    async fn ensure_callback_server(&self) {
        let mut running = self.callback_running.lock().await;
        if *running {
            return;
        }
        *running = true;

        let senders = Arc::clone(&self.senders);
        let running_flag = Arc::clone(&self.callback_running);

        let task = tokio::spawn(async move {
            if let Err(e) = run_callback_server(senders).await {
                error!("OAuth callback server error: {}", e);
                // Reset flag so next OAuth attempt can retry
                *running_flag.lock().await = false;
            }
        });
        *self.callback_task.lock().await = Some(task);

        info!("OAuth callback server started on port {}", CALLBACK_PORT);
    }

    /// Binds the loopback callback listener now, unless it is running, and
    /// says whether the bind worked (`ensure_callback_server`, which
    /// `generate_auth_url` calls, only logs a failed bind). The mobile engine
    /// calls it before `generate_auth_url`, whose own start is then a no-op.
    pub async fn start_callback_server(&self) -> Result<(), String> {
        let mut running = self.callback_running.lock().await;
        if *running {
            return Ok(());
        }
        let listener = TcpListener::bind(format!("127.0.0.1:{}", CALLBACK_PORT))
            .await
            .map_err(|e| format!("Failed to bind callback server: {}", e))?;
        let senders = Arc::clone(&self.senders);
        let running_flag = Arc::clone(&self.callback_running);
        let task = tokio::spawn(async move {
            if let Err(e) = serve_callbacks(listener, senders).await {
                error!("OAuth callback server error: {}", e);
                *running_flag.lock().await = false;
            }
        });
        *self.callback_task.lock().await = Some(task);
        *running = true;
        info!("OAuth callback server started on port {}", CALLBACK_PORT);
        Ok(())
    }

    /// Ends the callback listener and waits until its socket is closed, so
    /// the port is free when this returns. A later `generate_auth_url` or
    /// `start_callback_server` binds it again. The desktop never calls it.
    pub async fn shutdown_callback_server(&self) {
        let mut running = self.callback_running.lock().await;
        if let Some(task) = self.callback_task.lock().await.take() {
            task.abort();
            let _ = task.await;
        }
        *running = false;
    }

    /// Forgets the flow `state` and fails a pending `exchange_code` on it at
    /// once ("OAuth callback error: OAuth flow cancelled"). Unknown states
    /// are ignored.
    pub async fn cancel_flow(&self, state: &str) {
        self.pending.lock().await.remove(state);
        if let Some(tx) = self.senders.lock().await.remove(state) {
            let _ = tx.send(Err("OAuth flow cancelled".to_string()));
        }
    }
}

impl Default for OAuth2Manager {
    fn default() -> Self {
        Self::new()
    }
}

// ── Callback HTTP server ────────────────────────────────────────────────────

async fn run_callback_server(senders: SenderMap) -> Result<(), String> {
    let listener = TcpListener::bind(format!("127.0.0.1:{}", CALLBACK_PORT))
        .await
        .map_err(|e| format!("Failed to bind callback server: {}", e))?;
    serve_callbacks(listener, senders).await
}

/// The accept loop, split from the bind so a test can serve on a free port.
async fn serve_callbacks(listener: TcpListener, senders: SenderMap) -> Result<(), String> {
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(CALLBACK_PORT);
    loop {
        let (mut stream, peer) = listener
            .accept()
            .await
            .map_err(|e| format!("Accept failed: {}", e))?;

        let senders = Arc::clone(&senders);

        tokio::spawn(async move {
            // The one inbound connection on Network Activity: the browser
            // coming back with the sign-in code. Host is the peer; the path
            // and query (code, state) are never copied into the event.
            let peer_ip = peer.ip().to_string();
            let mut ev = NetEvent::out(Protocol::Http, &peer_ip, port, "sign-in");
            ev.direction = Direction::In;
            ev.ip = Some(peer_ip);
            let mut hit = Pending::new(ev);
            handle_callback(&mut stream, &senders, &mut hit.ev).await;
        });
    }
}

/// The OAuth values the loopback callback accepts.
#[derive(Debug, Default, PartialEq)]
struct CallbackParams {
    state: String,
    code: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

/// The query string of a `GET /callback?...` request line, or `None` when the
/// request is not for exactly the `/callback` path.
fn callback_query(first_line: &str) -> Option<&str> {
    let mut parts = first_line.split_whitespace();
    if parts.next() != Some("GET") {
        return None;
    }
    let target = parts.next()?;
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    (path == "/callback").then_some(query)
}

/// Parse the callback query deterministically (HTTP parameter pollution
/// guard). Each OAuth parameter (`state`, `code`, `error`,
/// `error_description`) may appear at most once; a repeated one, a missing or
/// empty `state`, or a query carrying both `code` and `error` is rejected as a
/// whole rather than resolved by first- or last-wins. Unknown parameters
/// (Google adds `scope`, `authuser`, `prompt`) are ignored.
fn parse_callback_params(query: &str) -> Result<CallbackParams, &'static str> {
    let mut out = CallbackParams::default();
    let mut state: Option<String> = None;
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        let slot = match k.as_ref() {
            "state" => &mut state,
            "code" => &mut out.code,
            "error" => &mut out.error,
            "error_description" => &mut out.error_description,
            _ => continue,
        };
        if slot.is_some() {
            return Err("duplicate parameter");
        }
        *slot = Some(v.into_owned());
    }
    out.state = match state {
        Some(s) if !s.is_empty() => s,
        _ => return Err("missing state"),
    };
    match (&out.code, &out.error) {
        (Some(_), Some(_)) => Err("both code and error"),
        (None, None) => Err("neither code nor error"),
        _ => Ok(out),
    }
}

/// The page the browser shows after the provider sends it back. `detail` is
/// HTML: the caller escapes what it did not write.
fn result_page(emoji: &str, title: &str, detail: &str) -> String {
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
        <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{title}</title></head>\
        <body style=\"font:18px/1.5 system-ui;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box;background:#1a1a2e;color:#e0e0e0\">\
        <div style=\"text-align:center;max-width:26em;overflow-wrap:anywhere\"><div aria-hidden=\"true\" style=\"font-size:72px;line-height:1.2\">{emoji}</div>\
        <h1 style=\"font-size:30px;line-height:1.2;margin:16px 0 8px\">{title}</h1><p>{detail}</p></div></body></html>"
    )
}

/// Answer one loopback request, noting its bytes and result in `ev`.
async fn handle_callback(stream: &mut tokio::net::TcpStream, senders: &SenderMap, ev: &mut NetEvent) {
    let mut buf = vec![0u8; 4096];
    let n = match stream.read(&mut buf).await {
        Ok(n) => n,
        Err(e) => {
            ev.result = e.to_string();
            return;
        }
    };
    ev.bytes_down = n as u64;

    let request = String::from_utf8_lossy(&buf[..n]);
    let first_line = request.lines().next().unwrap_or("");

    let query_str = match callback_query(first_line) {
        Some(q) => q,
        None => {
            let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n";
            ev.bytes_up = resp.len() as u64;
            ev.result = "HTTP 404".into();
            let _ = stream.write_all(resp.as_bytes()).await;
            return;
        }
    };

    // A polluted or contradictory query is refused before any pending flow is
    // looked up, so it can neither complete nor cancel a sign-in.
    let CallbackParams { state, code, error: error_param, error_description: error_desc } =
        match parse_callback_params(query_str) {
            Ok(p) => p,
            Err(reason) => {
                let body = "<html><body>Invalid request</body></html>";
                let resp = format!(
                    "HTTP/1.1 400 Bad Request\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                ev.bytes_up = resp.len() as u64;
                ev.result = format!("HTTP 400 ({reason})");
                let _ = stream.write_all(resp.as_bytes()).await;
                return;
            }
        };

    let html = if let Some(err) = error_param {
        let desc = error_desc.as_deref().unwrap_or(&err);
        if let Some(tx) = senders.lock().await.remove(&state) {
            let _ = tx.send(Err(desc.to_string()));
        }
        // `desc` is attacker-controllable (any process/tab that can
        // reach `127.0.0.1:19876/callback` supplies the query string).
        // Escape before it enters the HTML body.
        result_page("⚠️", "Sign-in failed", &format!("{}</p><p>You can close this window.", html_escape(desc)))
    } else if let Some(code) = code {
        if let Some(tx) = senders.lock().await.remove(&state) {
            let _ = tx.send(Ok(code));
        }
        result_page("🎉", "You're signed in!", "You can close this window and return to MailVault.")
    } else {
        "<html><body>Invalid request</body></html>".to_string()
    };

    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\r\n{}",
        html.len(),
        html
    );
    ev.bytes_up = response.len() as u64;
    ev.result = match stream.write_all(response.as_bytes()).await {
        Ok(()) => "ok".into(),
        Err(e) => e.to_string(),
    };
}

// ── Revocation on account removal ─────────────────────────────

const GOOGLE_REVOKE_ENDPOINT: &str = "https://oauth2.googleapis.com/revoke";

/// The token to revoke with Google when an account is removed, or `None`.
///
/// Only a grant issued to MailVault's own Google client is revoked. Google
/// revokes the whole grant (user + client), so revoking a token issued to
/// Thunderbird's shared public client would also sign the user out of their
/// own Thunderbird. Those grants are left for the user to remove at
/// myaccount.google.com/permissions. The refresh token is preferred: revoking
/// it ends every access token derived from it.
pub fn google_revocation_token(client_id: Option<&str>, refresh: Option<&str>, access: Option<&str>) -> Option<String> {
    revocation_token_for(own_google_client_id(), client_id, refresh, access)
}

fn revocation_token_for(own: Option<&str>, client_id: Option<&str>, refresh: Option<&str>, access: Option<&str>) -> Option<String> {
    let own = own.filter(|id| !id.is_empty())?;
    if client_id.map(str::trim) != Some(own) {
        return None;
    }
    [refresh, access].into_iter().flatten().map(str::trim).find(|t| !t.is_empty()).map(str::to_owned)
}

/// Revokes `token` with Google (RFC 7009). Best effort: the caller has
/// already deleted the token locally, so a failure (offline, already revoked)
/// is logged, never surfaced. The token never enters a log line.
pub async fn revoke_google_token(token: &str) -> Result<(), String> {
    revoke_at(GOOGLE_REVOKE_ENDPOINT, token).await
}

async fn revoke_at(endpoint: &str, token: &str) -> Result<(), String> {
    let client = crate::net_activity::http_client("sign-in", Some(Duration::from_secs(15)));
    let resp = client
        .send(client.post(endpoint).form(&[("token", token)]))
        .await
        .map_err(|e| format!("Revoke request failed: {}", crate::net_activity::error_chain(&e)))?;
    let status = resp.status();
    // 400 invalid_token: already revoked or expired, which is the goal.
    if status.is_success() || status.as_u16() == 400 {
        info!("[OAuth2] Google grant revoked ({})", status.as_u16());
        Ok(())
    } else {
        Err(format!("Revoke refused: HTTP {}", status.as_u16()))
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn callback_accepts_one_of_each_and_ignores_unknown_parameters() {
        let p = super::parse_callback_params("state=s1&code=c1&scope=a%20b&authuser=0").unwrap();
        assert_eq!(p.state, "s1");
        assert_eq!(p.code.as_deref(), Some("c1"));
        assert_eq!(p.error, None);
        let e = super::parse_callback_params("state=s1&error=access_denied&error_description=No").unwrap();
        assert_eq!(e.error.as_deref(), Some("access_denied"));
        assert_eq!(e.error_description.as_deref(), Some("No"));
    }

    #[test]
    fn callback_rejects_polluted_or_contradictory_queries() {
        use super::parse_callback_params as parse;
        for q in [
            "state=s1&state=s2&code=c",
            "state=s1&code=c1&code=c2",
            "state=s1&error=a&error=b",
            "state=s1&error=a&error_description=x&error_description=y",
            "state=s1&code=c&error=access_denied",
            "code=c",
            "state=&code=c",
            "state=s1",
            "",
        ] {
            assert!(parse(q).is_err(), "accepted polluted query {q:?}");
        }
    }

    #[test]
    fn callback_path_must_be_exactly_callback() {
        use super::callback_query as q;
        assert_eq!(q("GET /callback?state=s&code=c HTTP/1.1"), Some("state=s&code=c"));
        assert_eq!(q("GET /callback HTTP/1.1"), Some(""));
        assert_eq!(q("GET /x/callback?state=s HTTP/1.1"), None);
        assert_eq!(q("GET /callbackx?state=s HTTP/1.1"), None);
        assert_eq!(q("POST /callback?state=s HTTP/1.1"), None);
        assert_eq!(q("GET /favicon.ico?/callback HTTP/1.1"), None);
    }

    #[test]
    fn only_grants_of_our_own_google_client_are_revoked() {
        use super::revocation_token_for as pick;
        let own = Some("own.apps.googleusercontent.com");
        // Our client: refresh preferred, access as fallback.
        assert_eq!(pick(own, own, Some("r"), Some("a")).as_deref(), Some("r"));
        assert_eq!(pick(own, own, None, Some("a")).as_deref(), Some("a"));
        assert_eq!(pick(own, own, Some(" "), Some("a")).as_deref(), Some("a"));
        assert_eq!(pick(own, own, None, None), None);
        // Thunderbird's shared client, a missing stamp, Microsoft: never.
        assert_eq!(pick(own, Some(super::GOOGLE_THUNDERBIRD_CLIENT_ID), Some("r"), None), None);
        assert_eq!(pick(own, None, Some("r"), None), None);
        assert_eq!(pick(own, Some(super::MS_MAILVAULT_CLIENT_ID), Some("r"), None), None);
        // A build without our client revokes nothing.
        assert_eq!(pick(None, own, Some("r"), None), None);
        assert_eq!(pick(Some(""), Some(""), Some("r"), None), None);
    }

    /// The revoke call posts the token as a form field (RFC 7009) and treats
    /// 200 and 400 (already revoked) as done, anything else as a failure.
    #[tokio::test]
    async fn revoke_posts_the_token_and_accepts_already_revoked() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for (status, ok) in [("200 OK", true), ("400 Bad Request", true), ("503 Service Unavailable", false)] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/revoke", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let (mut s, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let mut got = String::new();
                while !got.contains("token=") {
                    let n = s.read(&mut buf).await.unwrap();
                    if n == 0 { break; }
                    got.push_str(&String::from_utf8_lossy(&buf[..n]));
                }
                s.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
                got
            });
            let result = super::revoke_at(&url, "tok-123").await;
            let request = server.await.unwrap();
            assert!(request.starts_with("POST /revoke"), "{request}");
            assert!(request.contains("token=tok-123"), "{request}");
            assert_eq!(result.is_ok(), ok, "{status}: {result:?}");
        }
    }

    #[test]
    fn refresh_failures_are_classified_once() {
        use super::*;
        use RefreshError::*;
        for (e, want) in [
            ("Token refresh failed: \"invalid_grant\" — Token has been expired or revoked.", Revoked),
            ("Token refresh failed: \"invalid_client\" — x", Revoked),
            ("Token refresh failed: \"unauthorized_client\" — x", Revoked),
            ("No access_token in refresh response", Revoked),
            ("This Google account was connected with a Google client this build does not include (x). Reconnect the account to fix it.", Revoked),
            ("the refresh returned no token", Revoked),
            ("Token refresh failed: \"temporarily_unavailable\" — busy", Transient),
            ("Token refresh failed: \"server_error\" — x", Transient),
            ("Refresh response parse failed: expected value at line 1 column 1", Transient),
            ("Refresh request failed: error sending request: client error (Connect): tcp connect error: deadline has elapsed", Network),
        ] {
            assert_eq!(RefreshError::of(e), want, "{e}");
        }
        assert!(Revoked.is_revoked() && !Transient.is_revoked() && !Network.is_revoked());
    }

    #[test]
    fn only_an_invalid_grant_answer_ends_the_grant() {
        use super::RefreshError;
        assert!(RefreshError::is_invalid_grant("Token refresh failed: \"invalid_grant\" \u{2014} Token has been expired or revoked."));
        assert!(RefreshError::is_invalid_grant("Token refresh failed: \"invalid_grant\" \u{2014} AADSTS50173: password changed"));
        for other in [
            "Token refresh failed: \"invalid_client\" \u{2014} x",
            "Token refresh failed: \"unauthorized_client\" \u{2014} x",
            "No access_token in refresh response",
            "This Google account was connected with a Google client this build does not include (x). Reconnect the account to fix it.",
            "the refresh returned no token",
            "Token refresh failed: \"temporarily_unavailable\" \u{2014} busy",
            "Refresh request failed: invalid_grant in a proxy page",
            "Refresh response parse failed: invalid_grant",
        ] {
            assert!(!RefreshError::is_invalid_grant(other), "{other}");
        }
    }

    #[test]
    fn the_refresh_margin_is_five_minutes() {
        use super::*;
        assert_eq!(REFRESH_MARGIN_MS, 300_000);
    }

    /// A release build ignores every token endpoint override: the env vars
    /// read as unset, and `set_token_endpoint_for_tests` does not exist (it
    /// would not compile here). Runs only as `cargo test --release`.
    #[cfg(not(debug_assertions))]
    #[test]
    fn release_builds_ignore_every_token_endpoint_override() {
        std::env::set_var("MAILVAULT_MS_TOKEN_ENDPOINT", "http://127.0.0.1:9");
        std::env::set_var("MAILVAULT_GOOGLE_TOKEN_ENDPOINT", "http://127.0.0.1:9");
        use super::*;
        assert_eq!(resolve_token_endpoint(MS_TOKEN_ENDPOINT, "MAILVAULT_MS_TOKEN_ENDPOINT"), MS_TOKEN_ENDPOINT);
        assert_eq!(resolve_token_endpoint(GOOGLE_TOKEN_ENDPOINT, "MAILVAULT_GOOGLE_TOKEN_ENDPOINT"), GOOGLE_TOKEN_ENDPOINT);
        assert_eq!(OAuth2Manager::new().token_endpoint("https://provider.example/token".to_string()), "https://provider.example/token");
    }

    /// The per-manager seam takes a loopback http URL only.
    #[cfg(debug_assertions)]
    #[test]
    fn the_test_token_endpoint_takes_loopback_http_only() {
        let m = super::OAuth2Manager::new();
        m.set_token_endpoint_for_tests(Some("https://login.example.com/token".to_string()));
        assert_eq!(m.token_endpoint("provider".to_string()), "provider");
        m.set_token_endpoint_for_tests(Some("http://127.0.0.1:4321".to_string()));
        assert_eq!(m.token_endpoint("provider".to_string()), "http://127.0.0.1:4321");
    }
    use super::{
        get_provider_config_with, google_client_for_new_sign_in, google_client_for_stamp, google_client_to_keep_with, html_escape,
        id_token_email, issued_flow_config, own_google_pair, GoogleClientChoice, DEFAULT_NEW_GOOGLE_CLIENT,
        GOOGLE_CLIENT_MAILVAULT, GOOGLE_CLIENT_THUNDERBIRD, GOOGLE_THUNDERBIRD_CLIENT_ID,
        GOOGLE_THUNDERBIRD_CLIENT_SECRET, OWN_GOOGLE_CLIENT_UNAVAILABLE,
    };

    const OWN_ID: &str = "own-client.apps.googleusercontent.com";
    const OWN_SECRET: &str = "own-secret";
    const OWN: Option<(&str, &str)> = Some((OWN_ID, OWN_SECRET));

    fn thunderbird() -> (String, String) {
        (GOOGLE_THUNDERBIRD_CLIENT_ID.to_string(), GOOGLE_THUNDERBIRD_CLIENT_SECRET.to_string())
    }

    fn own() -> (String, String) {
        (OWN_ID.to_string(), OWN_SECRET.to_string())
    }

    // ── Google client resolution ───────────────────────────────────────────

    #[test]
    fn the_compiled_pair_counts_only_when_both_halves_are_non_empty() {
        assert_eq!(own_google_pair(Some("id"), Some("secret")), Some(("id", "secret")));
        assert_eq!(own_google_pair(None, None), None);
        assert_eq!(own_google_pair(Some("id"), None), None);
        assert_eq!(own_google_pair(None, Some("secret")), None);
        assert_eq!(own_google_pair(Some(""), Some("secret")), None);
        assert_eq!(own_google_pair(Some("id"), Some("")), None);
        assert_eq!(own_google_pair(Some("  "), Some("secret")), None);
    }

    #[test]
    fn the_default_for_a_new_google_sign_in_is_thunderbird_until_google_verifies_ours() {
        assert_eq!(DEFAULT_NEW_GOOGLE_CLIENT, "thunderbird");
        assert_eq!(DEFAULT_NEW_GOOGLE_CLIENT, GOOGLE_CLIENT_THUNDERBIRD);
    }

    #[test]
    fn a_new_sign_in_with_no_preference_uses_thunderbird_even_when_ours_is_compiled_in() {
        for compiled in [None, OWN] {
            assert_eq!(google_client_for_new_sign_in(None, compiled), Ok(thunderbird()));
            assert_eq!(google_client_for_new_sign_in(Some(""), compiled), Ok(thunderbird()));
            assert_eq!(google_client_for_new_sign_in(Some("  "), compiled), Ok(thunderbird()));
        }
    }

    #[test]
    fn a_thunderbird_preference_or_an_unknown_one_uses_thunderbird() {
        for compiled in [None, OWN] {
            assert_eq!(google_client_for_new_sign_in(Some(GOOGLE_CLIENT_THUNDERBIRD), compiled), Ok(thunderbird()));
            assert_eq!(google_client_for_new_sign_in(Some("someone-else"), compiled), Ok(thunderbird()));
        }
    }

    #[test]
    fn a_mailvault_preference_uses_our_client_when_compiled_in() {
        assert_eq!(google_client_for_new_sign_in(Some(GOOGLE_CLIENT_MAILVAULT), OWN), Ok(own()));
        assert_eq!(google_client_for_new_sign_in(Some(" mailvault "), OWN), Ok(own()));
    }

    #[test]
    fn a_mailvault_preference_without_the_compiled_pair_is_an_error_not_a_fallback() {
        let err = google_client_for_new_sign_in(Some(GOOGLE_CLIENT_MAILVAULT), None).unwrap_err();
        assert_eq!(err, OWN_GOOGLE_CLIENT_UNAVAILABLE);
        assert!(err.starts_with("E_GOOGLE_OWN_CLIENT_UNAVAILABLE"), "{err}");
        assert!(err.contains("This build of MailVault does not include its own Google sign-in."), "{err}");
    }

    #[test]
    fn no_stamp_or_an_empty_one_means_thunderbird_with_or_without_our_client() {
        for compiled in [None, OWN] {
            assert_eq!(google_client_for_stamp(None, compiled), Ok(thunderbird()));
            assert_eq!(google_client_for_stamp(Some(""), compiled), Ok(thunderbird()));
        }
    }

    #[test]
    fn a_thunderbird_stamp_gets_thunderbirds_pair_even_when_ours_is_compiled_in() {
        for compiled in [None, OWN] {
            assert_eq!(google_client_for_stamp(Some(GOOGLE_THUNDERBIRD_CLIENT_ID), compiled), Ok(thunderbird()));
        }
    }

    #[test]
    fn our_stamp_gets_our_matched_pair_when_compiled_in() {
        assert_eq!(google_client_for_stamp(Some(OWN_ID), OWN), Ok(own()));
    }

    #[test]
    fn our_stamp_without_the_compiled_pair_is_an_error_not_a_fallback() {
        let err = google_client_for_stamp(Some(OWN_ID), None).unwrap_err();
        assert!(err.contains(OWN_ID), "{err}");
        assert!(err.contains("Reconnect"), "{err}");
    }

    #[test]
    fn an_unknown_stamp_is_an_error_whether_or_not_ours_is_compiled_in() {
        for compiled in [None, OWN] {
            let err = google_client_for_stamp(Some("someone-elses.apps.googleusercontent.com"), compiled).unwrap_err();
            assert!(err.contains("someone-elses"), "{err}");
        }
    }

    #[test]
    fn signing_in_again_keeps_the_app_the_account_uses() {
        for compiled in [None, OWN] {
            for stamp in [None, Some(""), Some(GOOGLE_THUNDERBIRD_CLIENT_ID)] {
                assert_eq!(google_client_to_keep_with(stamp, compiled), Some(GOOGLE_CLIENT_THUNDERBIRD));
            }
        }
        assert_eq!(google_client_to_keep_with(Some(OWN_ID), OWN), Some(GOOGLE_CLIENT_MAILVAULT));
        assert_eq!(google_client_to_keep_with(Some(OWN_ID), None), None);
    }

    #[test]
    fn a_google_config_always_carries_a_matched_id_and_secret() {
        let new = get_provider_config_with("google", GoogleClientChoice::NewSignIn(None), OWN).unwrap();
        assert_eq!(
            (new.client_id, new.client_secret),
            (GOOGLE_THUNDERBIRD_CLIENT_ID.to_string(), Some(GOOGLE_THUNDERBIRD_CLIENT_SECRET.to_string()))
        );

        let chosen = get_provider_config_with("google", GoogleClientChoice::NewSignIn(Some("mailvault")), OWN).unwrap();
        assert_eq!((chosen.client_id, chosen.client_secret), (OWN_ID.to_string(), Some(OWN_SECRET.to_string())));
        assert!(get_provider_config_with("google", GoogleClientChoice::NewSignIn(Some("mailvault")), None).is_err());

        let legacy = get_provider_config_with("google", GoogleClientChoice::Issued(None), OWN).unwrap();
        assert_eq!(
            (legacy.client_id, legacy.client_secret),
            (GOOGLE_THUNDERBIRD_CLIENT_ID.to_string(), Some(GOOGLE_THUNDERBIRD_CLIENT_SECRET.to_string()))
        );

        assert!(get_provider_config_with("google", GoogleClientChoice::Issued(Some("nope")), OWN).is_err());
    }

    #[test]
    fn microsoft_ignores_the_google_client_and_never_sends_a_secret() {
        let plain = get_provider_config_with("microsoft", GoogleClientChoice::NewSignIn(Some("mailvault")), None).unwrap();
        let stamped = get_provider_config_with("microsoft", GoogleClientChoice::Issued(Some("nope")), None).unwrap();
        assert_eq!(plain.client_id, stamped.client_id);
        assert!(plain.client_secret.is_none() && stamped.client_secret.is_none());
    }

    /// An auth code is bound to the client that requested it: the exchange
    /// resolves the client from the id stored with the pending flow, so a
    /// Thunderbird-issued flow stays Thunderbird's after our client is
    /// compiled in, and ours stays ours.
    #[test]
    fn the_exchange_uses_the_client_the_auth_url_was_built_with() {
        let tb = issued_flow_config("google", Some(GOOGLE_THUNDERBIRD_CLIENT_ID), None, None, OWN).unwrap();
        assert_eq!((tb.client_id, tb.client_secret), (GOOGLE_THUNDERBIRD_CLIENT_ID.to_string(), Some(GOOGLE_THUNDERBIRD_CLIENT_SECRET.to_string())));

        let ours = issued_flow_config("google", Some(OWN_ID), None, None, OWN).unwrap();
        assert_eq!((ours.client_id, ours.client_secret), (OWN_ID.to_string(), Some(OWN_SECRET.to_string())));

        assert!(issued_flow_config("google", Some(OWN_ID), None, None, None).is_err());
    }

    #[test]
    fn a_microsoft_refresh_is_unchanged_by_a_stamp_and_keeps_its_overrides() {
        let config = issued_flow_config("microsoft", Some("whatever"), Some("custom-ms-id"), Some("tenant-1"), OWN).unwrap();
        assert_eq!(config.client_id, "custom-ms-id");
        assert!(config.auth_endpoint.contains("/tenant-1/"));
        assert!(config.client_secret.is_none());
    }

    // ── Full flow against a loopback token endpoint ────────────────────────

    /// A loopback token endpoint that records every request body and answers
    /// each with `reply`. Debug builds only honour the endpoint override.
    #[cfg(debug_assertions)]
    async fn mock_token_endpoint(reply: &'static str) -> std::sync::Arc<std::sync::Mutex<Vec<String>>> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        std::env::set_var("MAILVAULT_GOOGLE_TOKEN_ENDPOINT", format!("http://127.0.0.1:{port}"));
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = std::sync::Arc::clone(&seen);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { return };
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                // Headers and body can arrive in separate writes: read until
                // the declared Content-Length of body has landed.
                let body = loop {
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break String::new();
                    }
                    raw.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&raw).to_string();
                    if let Some((head, body)) = text.split_once("\r\n\r\n") {
                        let want = head
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                            .unwrap_or(0);
                        if body.len() >= want {
                            break body.to_string();
                        }
                    }
                };
                log.lock().unwrap().push(body);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });
        seen
    }

    #[cfg(debug_assertions)]
    fn form_field(body: &str, key: &str) -> Option<String> {
        url::form_urlencoded::parse(body.as_bytes()).find(|(k, _)| k == key).map(|(_, v)| v.to_string())
    }

    /// One test, sequential steps: the token-endpoint override is a
    /// process-wide env var.
    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn google_flows_post_a_matched_pair_and_report_the_client_they_used() {
        let seen = mock_token_endpoint(r#"{"access_token":"at","refresh_token":"rt","expires_in":3600}"#).await;
        let manager = super::OAuth2Manager::new();

        // New sign-in with no preference: Thunderbird's, in every build. The id
        // in the auth URL is the id stored with the flow.
        let auth = manager.generate_auth_url(None, Some("google".into()), None, None, false, None).await.unwrap();
        let url_client = form_field(auth.auth_url.split('?').nth(1).unwrap(), "client_id").unwrap();
        assert_eq!(url_client, GOOGLE_THUNDERBIRD_CLIENT_ID);
        assert_eq!(manager.pending.lock().await.get(&auth.state).unwrap().client_id, url_client);

        assert!(manager.deliver_code_for_tests(&auth.state, "the-code").await);
        let exchanged = manager.exchange_code(&auth.state).await.unwrap();
        let exchange_body = seen.lock().unwrap().pop().unwrap();
        assert_eq!(form_field(&exchange_body, "grant_type").as_deref(), Some("authorization_code"));
        assert_eq!(form_field(&exchange_body, "client_id").as_deref(), Some(url_client.as_str()));
        assert_eq!(form_field(&exchange_body, "client_secret").as_deref(), Some(GOOGLE_THUNDERBIRD_CLIENT_SECRET));
        assert_eq!(exchanged.client_id, url_client);

        // An explicit "thunderbird" is the same.
        let auth = manager
            .generate_auth_url(None, Some("google".into()), None, None, false, Some("thunderbird"))
            .await
            .unwrap();
        assert_eq!(manager.pending.lock().await.get(&auth.state).unwrap().client_id, GOOGLE_THUNDERBIRD_CLIENT_ID);

        // "mailvault": ours stored with the flow and posted by the exchange when
        // this build includes it, else a refusal and no flow registered.
        let before = manager.pending.lock().await.len();
        match super::own_google_client_id() {
            Some(own_id) => {
                let auth = manager
                    .generate_auth_url(None, Some("google".into()), None, None, false, Some("mailvault"))
                    .await
                    .unwrap();
                let url_client = form_field(auth.auth_url.split('?').nth(1).unwrap(), "client_id").unwrap();
                assert_eq!(url_client, own_id);
                assert_eq!(manager.pending.lock().await.get(&auth.state).unwrap().client_id, own_id);
                assert!(manager.deliver_code_for_tests(&auth.state, "the-code").await);
                let exchanged = manager.exchange_code(&auth.state).await.unwrap();
                let body = seen.lock().unwrap().pop().unwrap();
                assert_eq!(form_field(&body, "client_id").as_deref(), Some(own_id));
                assert_eq!(exchanged.client_id, own_id);
            }
            None => {
                let err = manager
                    .generate_auth_url(None, Some("google".into()), None, None, false, Some("mailvault"))
                    .await
                    .err()
                    .expect("a build without our client must refuse it");
                assert_eq!(err, OWN_GOOGLE_CLIENT_UNAVAILABLE);
                assert_eq!(manager.pending.lock().await.len(), before);
            }
        }

        // Refresh with the recorded client and with none (a legacy account).
        let stamped = manager
            .refresh_token("rt", Some("google".into()), None, None, false, Some(GOOGLE_THUNDERBIRD_CLIENT_ID.into()))
            .await
            .unwrap();
        let body = seen.lock().unwrap().pop().unwrap();
        assert_eq!(form_field(&body, "client_id").as_deref(), Some(GOOGLE_THUNDERBIRD_CLIENT_ID));
        assert_eq!(form_field(&body, "client_secret").as_deref(), Some(GOOGLE_THUNDERBIRD_CLIENT_SECRET));
        assert_eq!(stamped.client_id, GOOGLE_THUNDERBIRD_CLIENT_ID);

        let legacy = manager.refresh_token("rt", Some("google".into()), None, None, false, None).await.unwrap();
        let body = seen.lock().unwrap().pop().unwrap();
        assert_eq!(form_field(&body, "client_id").as_deref(), Some(GOOGLE_THUNDERBIRD_CLIENT_ID));
        assert_eq!(legacy.client_id, GOOGLE_THUNDERBIRD_CLIENT_ID);

        // An id this build cannot pair fails before anything is posted.
        let before = seen.lock().unwrap().len();
        let err = manager
            .refresh_token("rt", Some("google".into()), None, None, false, Some("unknown.apps.googleusercontent.com".into()))
            .await
            .err()
            .expect("an unpairable client id must fail");
        assert!(err.contains("unknown.apps.googleusercontent.com"), "{err}");
        assert_eq!(seen.lock().unwrap().len(), before);
    }

    /// Network Activity: a hit on the sign-in loopback is an inbound event,
    /// and the code and state in its query never reach it.
    #[tokio::test]
    async fn a_hit_on_the_sign_in_loopback_is_recorded_inbound() {
        use crate::net_activity::{snapshot, Direction, Protocol};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(super::serve_callbacks(listener, Default::default()));

        let mut browser = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        browser
            .write_all(b"GET /callback?state=st4te-x&code=s3cret-code HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let mut reply = Vec::new();
        browser.read_to_end(&mut reply).await.unwrap();
        assert!(reply.starts_with(b"HTTP/1.1 200"), "{}", String::from_utf8_lossy(&reply));

        // Recorded as the handler's task ends, which may trail the reply.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let e = loop {
            if let Some(e) = snapshot().into_iter().find(|e| e.port == port && e.direction == Direction::In) {
                break e;
            }
            assert!(std::time::Instant::now() < deadline, "no inbound event on port {port}");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        };
        assert_eq!(e.protocol, Protocol::Http);
        assert_eq!(e.purpose, "sign-in");
        assert_eq!(e.host, "127.0.0.1");
        assert_eq!(e.result, "ok");
        assert!(e.bytes_down > 0);
        assert_eq!(e.bytes_up, reply.len() as u64);
        let json = serde_json::to_string(&e).unwrap();
        assert!(!json.contains("s3cret-code") && !json.contains("st4te-x"), "{json}");
    }

    /// The phone shows this page in its sign-in sheet: with no viewport it is
    /// laid out 980px wide and shrunk until the text cannot be read.
    #[tokio::test]
    async fn the_sign_in_result_page_fits_a_phone() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(super::serve_callbacks(listener, Default::default()));

        for (query, shown) in [
            ("state=s&code=c", "🎉"),
            ("state=s&error=access_denied&error_description=%3Cb%3ENo", "&lt;b&gt;No"),
        ] {
            let mut browser = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            browser.write_all(format!("GET /callback?{query} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes()).await.unwrap();
            let mut reply = String::new();
            browser.read_to_string(&mut reply).await.unwrap();
            assert!(reply.contains("name=\"viewport\" content=\"width=device-width"), "{reply}");
            assert!(reply.contains(shown), "{reply}");
        }
    }

    /// Build a fake (unsigned) id_token: two base64url segments joined by
    /// dots, matching what `id_token_email` reads — it never checks the
    /// signature, so a dummy header and no third segment are enough.
    fn fake_id_token(claims_json: &str) -> String {
        use base64::Engine;
        let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        format!("{}.{}.sig", enc.encode(b"{}"), enc.encode(claims_json.as_bytes()))
    }

    #[test]
    fn id_token_email_reads_the_email_claim() {
        let token = fake_id_token(r#"{"email":"user@gmail.com","sub":"123"}"#);
        assert_eq!(id_token_email(&token).as_deref(), Some("user@gmail.com"));
    }

    #[test]
    fn id_token_email_falls_back_to_preferred_username() {
        let token = fake_id_token(r#"{"preferred_username":"user@outlook.com"}"#);
        assert_eq!(id_token_email(&token).as_deref(), Some("user@outlook.com"));
    }

    #[test]
    fn id_token_email_is_none_when_neither_claim_is_present() {
        let token = fake_id_token(r#"{"sub":"123"}"#);
        assert_eq!(id_token_email(&token), None);
    }

    #[test]
    fn id_token_email_is_none_for_garbage_input() {
        assert_eq!(id_token_email("not-a-jwt"), None);
        assert_eq!(id_token_email(""), None);
        assert_eq!(id_token_email("only.one.dot.too.many"), None);
    }

    #[test]
    fn html_escape_neutralizes_script_injection() {
        let esc = html_escape("<script>alert(1)</script>");
        assert!(!esc.contains('<'));
        assert!(!esc.contains('>'));
        assert_eq!(esc, "&lt;script&gt;alert(1)&lt;/script&gt;");
    }

    #[test]
    fn html_escape_handles_ampersand_and_quotes() {
        assert_eq!(
            html_escape(r#"A&B "c" 'd'"#),
            "A&amp;B &quot;c&quot; &#39;d&#39;"
        );
    }

    #[test]
    fn html_escape_leaves_plain_text_intact() {
        assert_eq!(html_escape("access denied — try again"), "access denied — try again");
    }
}
