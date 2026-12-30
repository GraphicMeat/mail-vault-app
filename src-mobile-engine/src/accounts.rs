//! Accounts: `mobile.accounts.{list,test,add,update,remove}` (IMAP password accounts; `add` with
//! `kind: "jmap"` is `backend::jmap::add`) and
//! [`AccountRow`], the one way the engine reads an account's settings.
//!
//! The secret goes to the platform secret store, as a [`Credential`] envelope, and nowhere else:
//! never into `mobile.db`, a reply, a log line or an error message (core's error strings carry the
//! address, not the password, and [`scrub`] strips the password anyway before a message leaves
//! this module).

use crate::db::{Engine, EngineError, Shared, PER_ACCOUNT_TABLES};
use crate::rpc::{parse, RpcError};
use crate::secrets::Credential;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::time::{SystemTime, UNIX_EPOCH};

/// The typed failure codes of the accounts RPCs. The UI translates them; the message beside each
/// is for logs only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    AuthFailed,
    HostUnreachable,
    TlsFailed,
    Timeout,
    Duplicate,
    Invalid,
    SmtpFailed,
    /// An OAuth account whose grant the provider no longer honours: nothing reaches its server
    /// until the user signs in again (`mobile.oauth.reauth`).
    NeedsAuth,
    /// The user closed the sign-in sheet or cancelled the flow.
    Cancelled,
}

impl Code {
    pub fn as_str(self) -> &'static str {
        match self {
            Code::AuthFailed => "AUTH_FAILED",
            Code::HostUnreachable => "HOST_UNREACHABLE",
            Code::TlsFailed => "TLS_FAILED",
            Code::Timeout => "TIMEOUT",
            Code::Duplicate => "DUPLICATE",
            Code::Invalid => "INVALID",
            Code::SmtpFailed => "SMTP_FAILED",
            Code::NeedsAuth => "NEEDS_AUTH",
            Code::Cancelled => "CANCELLED",
        }
    }
}

/// The one place core's `String` errors become codes: core's own classifier
/// ([`classify_connection_error`], the one the daemon words desktop errors with) decides, after
/// [`is_transient_refusal`], so no refusal the server marks as temporary (RFC 5530 codes, Gmail's
/// `[ALERT] Too many simultaneous connections`) ever reads as a wrong password and holds the
/// account. Core knows no `Timeout` of its own (it is one class with a dropped port) and leaves a
/// socket lost mid-session as `Other`, since desktop's pool retries those before anything is
/// classified; the engine reads both from the text.
pub fn map_error(msg: &str) -> Code {
    use mailvault_core::net::{classify_connection_error, ConnectionFailure as F};
    if mailvault_core::imap::refusal::is_transient_refusal(msg) {
        return Code::HostUnreachable;
    }
    match classify_connection_error(msg) {
        F::Tls => Code::TlsFailed,
        F::Auth => Code::AuthFailed,
        F::BlockedOrTimeout if timed_out(msg) => Code::Timeout,
        // ImapDisabled: the password was right (Outlook.com with IMAP off): never a hold.
        F::Throttled | F::ImapDisabled | F::Dns | F::Refused | F::Offline | F::BlockedOrTimeout => Code::HostUnreachable,
        F::Other if lost_connection(msg) => Code::HostUnreachable,
        F::Other => Code::Invalid,
    }
}

/// Core's `BlockedOrTimeout` that is a timeout, not a missing route.
fn timed_out(msg: &str) -> bool {
    let m = msg.to_ascii_lowercase();
    ["timed out", "timeout", "deadline has elapsed", "(os error 60)", "(os error 110)", "(os error 10060)"]
        .iter()
        .any(|n| m.contains(n))
}

/// A connection that broke, or never got as far as a greeting: core's pool words, plus the
/// connect-stage texts core's classifier has no class for.
fn lost_connection(msg: &str) -> bool {
    let m = msg.to_ascii_lowercase();
    mailvault_core::imap::pool::is_connection_lost(msg)
        || ["connection abort", "tcp connect", "failed to read server greeting", "failed to read greeting"]
            .iter()
            .any(|n| m.contains(n))
}

/// The error message for a reply: core's text with the password removed.
fn scrub(msg: &str, password: &str) -> String {
    mailvault_core::secret_scrub::scrub(msg, &[password])
}

/// `imapDisabled: true` when the server took the sign-in but serves no IMAP (Outlook.com with
/// "Let devices and apps use IMAP" off, core's `ImapDisabled`): the add screen shows desktop's
/// Outlook IMAP help (OutlookImapHelp.jsx) under the error.
pub(crate) fn failure(code: Code, message: impl Into<String>) -> Value {
    let message = message.into();
    let mut v = json!({ "ok": false, "code": code.as_str(), "message": message });
    if matches!(mailvault_core::net::classify_connection_error(&message), mailvault_core::net::ConnectionFailure::ImapDisabled) {
        v["imapDisabled"] = json!(true);
    }
    v
}

/// What signing in to an account needs from its row. `auth` is `password`, `oauth2` or `bearer`;
/// `security` and `smtp_security` are `ssl`, `starttls` or `none`.
#[derive(Clone)]
pub(crate) struct AccountRow {
    pub(crate) email: String,
    /// `imap`, `graph` or `jmap`: the backend the account talks through.
    pub(crate) kind: String,
    pub(crate) auth: String,
    pub(crate) imap_host: String,
    pub(crate) imap_port: u16,
    pub(crate) security: String,
    pub(crate) smtp_host: Option<String>,
    pub(crate) smtp_port: Option<u16>,
    pub(crate) smtp_security: Option<String>,
    /// The name outgoing mail is from; empty for none.
    pub(crate) display_name: String,
    /// `google`, `microsoft`, ... when the account was added through a provider.
    pub(crate) provider: Option<String>,
    /// A JMAP account's session URL.
    pub(crate) jmap_url: Option<String>,
    /// The user name a JMAP account signs in with, when it is not the address.
    pub(crate) login: Option<String>,
}

impl AccountRow {
    /// A password account that has no row yet (the add form, `net::test_login`).
    pub(crate) fn password(email: &str, imap_host: &str, imap_port: u16, security: &str) -> AccountRow {
        AccountRow {
            email: email.into(),
            kind: "imap".into(),
            auth: "password".into(),
            imap_host: imap_host.into(),
            imap_port,
            security: security.into(),
            smtp_host: None,
            smtp_port: None,
            smtp_security: None,
            display_name: String::new(),
            provider: None,
            jmap_url: None,
            login: None,
        }
    }
}

/// Account `id`'s row, or `None` when there is no such account.
pub(crate) fn load_account(shared: &Shared, id: &str) -> Result<Option<AccountRow>, EngineError> {
    shared.read(|c| {
        c.query_row(
            "SELECT email, auth, imap_host, imap_port, security, smtp_host, smtp_port, smtp_security, display_name, provider, kind, jmap_url, login
             FROM accounts WHERE id = ?1",
            [id],
            |r| {
                Ok(AccountRow {
                    email: r.get(0)?,
                    kind: r.get(10)?,
                    auth: r.get(1)?,
                    imap_host: r.get(2)?,
                    imap_port: r.get::<_, i64>(3)? as u16,
                    security: r.get(4)?,
                    smtp_host: r.get(5)?,
                    smtp_port: r.get::<_, Option<i64>>(6)?.map(|p| p as u16),
                    smtp_security: r.get(7)?,
                    display_name: r.get(8)?,
                    provider: r.get(9)?,
                    jmap_url: r.get(11)?,
                    login: r.get(12)?,
                })
            },
        )
        .optional()
    })
}

impl Engine {
    /// Every account id, oldest first. For the shell's one-time secret re-save at startup, which
    /// must not go through [`Engine::rpc`]: the first RPC starts the journal replay, and replay
    /// reads secrets.
    pub fn account_ids(&self) -> Result<Vec<String>, EngineError> {
        self.read(|c| {
            let mut st = c.prepare_cached("SELECT id FROM accounts ORDER BY created_ms, id")?;
            let ids = st.query_map([], |r| r.get(0))?.collect::<Result<Vec<String>, _>>()?;
            Ok(ids)
        })
    }
}

struct Form {
    email: String,
    password: String,
    imap_host: String,
    imap_port: u16,
    security: String,
    smtp_host: String,
    smtp_port: u16,
    smtp_security: String,
    display_name: Option<String>,
}

/// Reads the form by hand: serde's errors echo the offending value ("invalid type: integer
/// `12345`"), which for the password field would put the secret in a reply. Every error here names
/// the field only.
fn read_form(params: &Value) -> Result<Form, String> {
    let obj = params.as_object().ok_or("params must be an object")?;
    let text = |k: &str| -> Result<String, String> {
        match obj.get(k) {
            Some(Value::String(s)) => Ok(s.clone()),
            _ => Err(format!("{k} must be a string")),
        }
    };
    let port = match obj.get("imapPort").and_then(Value::as_u64) {
        Some(p) if (1..=65535).contains(&p) => p as u16,
        _ => return Err("imapPort must be 1-65535".into()),
    };
    let smtp_port = match obj.get("smtpPort") {
        None | Some(Value::Null) => 465,
        Some(v) => match v.as_u64() {
            Some(p) if (1..=65535).contains(&p) => p as u16,
            _ => return Err("smtpPort must be 1-65535".into()),
        },
    };
    let optional_text = |k: &str, default: &str| -> Result<String, String> {
        match obj.get(k) {
            None | Some(Value::Null) => Ok(default.to_string()),
            Some(Value::String(s)) => Ok(s.clone()),
            _ => Err(format!("{k} must be a string")),
        }
    };
    let email = text("email")?;
    // `smtp.<domain>` unless given; a plain user name must come with one (`validate`).
    let default_smtp = email.rsplit_once('@').map(|(_, d)| format!("smtp.{}", d.trim())).unwrap_or_default();
    let display_name = match obj.get("displayName") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        _ => return Err("displayName must be a string".into()),
    };
    Ok(Form {
        email,
        password: text("password")?,
        imap_host: text("imapHost")?,
        imap_port: port,
        security: text("security")?,
        smtp_host: optional_text("smtpHost", &default_smtp)?,
        smtp_port,
        smtp_security: optional_text("smtpSecurity", "ssl")?,
        display_name,
    })
}

/// Whether `s` is `name@domain`.
pub(crate) fn is_address(s: &str) -> bool {
    s.find('@').is_some_and(|i| i > 0 && i + 1 < s.len()) && !s.chars().any(char::is_whitespace)
}

/// Whether `s` can sign in to a mail server: an address, or a plain user name as desktop takes one.
pub(crate) fn is_login(s: &str) -> bool {
    is_address(s) || (!s.is_empty() && !s.chars().any(|c| c == '@' || c.is_whitespace()))
}

impl Form {
    /// Trims the text fields; the first problem comes back as the reply's message.
    fn from_params(params: &Value) -> Result<Form, Value> {
        read_form(params).and_then(Form::validate).map_err(|m| failure(Code::Invalid, m))
    }

    fn validate(mut self) -> Result<Form, String> {
        self.email = self.email.trim().to_string();
        self.imap_host = self.imap_host.trim().to_string();
        if !is_login(&self.email) {
            return Err("email is not an address or a user name".into());
        }
        if self.imap_host.is_empty() {
            return Err("imapHost is empty".into());
        }
        if self.imap_port == 0 {
            return Err("imapPort must be 1-65535".into());
        }
        if self.password.is_empty() {
            return Err("password is empty".into());
        }
        if !matches!(self.security.as_str(), "ssl" | "starttls" | "none") {
            return Err("security must be ssl, starttls or none".into());
        }
        self.smtp_host = self.smtp_host.trim().to_string();
        if self.smtp_host.is_empty() {
            return Err("smtpHost is empty".into());
        }
        if !matches!(self.smtp_security.as_str(), "ssl" | "starttls") {
            return Err("smtpSecurity must be ssl or starttls".into());
        }
        Ok(self)
    }

    /// Signs in to IMAP, then to SMTP, with the form's values. `Err` is the reply to send: IMAP
    /// failures keep their own codes, any SMTP failure is `SMTP_FAILED`.
    fn test_login(&self) -> Result<u32, Value> {
        let mut row = AccountRow::password(&self.email, &self.imap_host, self.imap_port, &self.security);
        row.smtp_host = Some(self.smtp_host.clone());
        row.smtp_port = Some(self.smtp_port);
        row.smtp_security = Some(self.smtp_security.clone());
        let cred = Credential::from_password(&self.password);
        let count = crate::net::login(&row, &cred).map_err(|e| failure(map_error(&e), scrub(&e, &self.password)))?;
        crate::net::test_smtp(&row, &cred).map_err(|e| failure(Code::SmtpFailed, scrub(&e, &self.password)))?;
        Ok(count)
    }
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// `acc_` + 16 hex chars from a random u64: the per-process `RandomState` keys come from the OS,
/// mixed with the clock so two ids in one process differ. Never derived from the email.
pub(crate) fn new_account_id() -> String {
    let mut h = RandomState::new().build_hasher();
    h.write_u128(SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    format!("acc_{:016x}", h.finish())
}

pub(crate) fn account_json(id: &str, email: &str, display_name: &str, host: &str, port: i64, security: &str, smtp: (Option<String>, Option<i64>, Option<String>)) -> Value {
    json!({
        "id": id, "email": email, "displayName": display_name, "imapHost": host, "imapPort": port, "security": security,
        "smtpHost": smtp.0, "smtpPort": smtp.1, "smtpSecurity": smtp.2,
    })
}

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

/// The account list's order: the desktop's positions from an import first, then accounts added on
/// the phone, oldest first.
pub(crate) const LIST_ORDER: &str = "sort_order IS NULL, sort_order, created_ms, id";

pub(crate) fn list(engine: &Engine, _: Value) -> Result<Value, RpcError> {
    let accounts = engine
        .read(|c| {
            let mut st = c.prepare_cached(&format!(
                "SELECT id, email, display_name, imap_host, imap_port, security, smtp_host, smtp_port, smtp_security, kind, provider, needs_auth,
                        auth, EXISTS(SELECT 1 FROM settings s WHERE s.key = 'bg.authRefused.' || accounts.id), color, {hidden}, {image}
                 FROM accounts ORDER BY {LIST_ORDER}",
                hidden = crate::account_settings::HIDDEN_SQL.replace("{account}", "accounts.id"),
                image = crate::account_settings::IMAGE_SQL.replace("{account}", "accounts.id")
            ))?;
            let rows = st
                .query_map([], |r| {
                    let mut a = account_json(
                        &r.get::<_, String>(0)?,
                        &r.get::<_, String>(1)?,
                        &r.get::<_, String>(2)?,
                        &r.get::<_, String>(3)?,
                        r.get(4)?,
                        &r.get::<_, String>(5)?,
                        (r.get(6)?, r.get(7)?, r.get(8)?),
                    );
                    a["kind"] = json!(r.get::<_, String>(9)?);
                    a["provider"] = json!(r.get::<_, Option<String>>(10)?);
                    a["needsAuth"] = json!(r.get::<_, i64>(11)? != 0);
                    // Signs in with OAuth (a refused grant is `needsAuth`), not a password.
                    a["oauth"] = json!(r.get::<_, String>(12)? == "oauth2");
                    // The server refused its password: nothing dials it until the user's Retry.
                    a["authRefused"] = json!(r.get::<_, bool>(13)?);
                    // The desktop's color, from an import; none for an account added here.
                    a["color"] = json!(r.get::<_, Option<String>>(14)?);
                    // Hidden (from the desktop, or in Settings): left out of the switcher, the
                    // drawer and All Inboxes, still listed in Settings.
                    a["hidden"] = json!(r.get::<_, bool>(15)?);
                    // The account's own picture (Settings), drawn instead of its initial.
                    a["image"] = json!(r.get::<_, Option<String>>(16)?);
                    Ok(a)
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .map_err(internal)?;
    Ok(json!({ "accounts": accounts }))
}

pub(crate) fn test(_: &Engine, params: Value) -> Result<Value, RpcError> {
    let form = match Form::from_params(&params) {
        Ok(f) => f,
        Err(reply) => return Ok(reply),
    };
    Ok(match form.test_login() {
        Ok(count) => json!({ "ok": true, "messageCount": count }),
        Err(reply) => reply,
    })
}

pub(crate) fn email_taken(engine: &Engine, email: &str) -> Result<bool, RpcError> {
    engine
        .read(|c| {
            c.query_row("SELECT 1 FROM accounts WHERE email = ?1 COLLATE NOCASE", [email], |_| Ok(()))
                .optional()
                .map(|o| o.is_some())
        })
        .map_err(internal)
}

pub(crate) fn add(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    if params.get("kind").and_then(Value::as_str) == Some("jmap") {
        return crate::backend::jmap::add(engine, params);
    }
    let form = match Form::from_params(&params) {
        Ok(f) => f,
        Err(reply) => return Ok(reply),
    };
    if email_taken(engine, &form.email)? {
        return Ok(failure(Code::Duplicate, "this account is already added"));
    }
    // Always test here: a prior `accounts.test` proves nothing about these values.
    if let Err(reply) = form.test_login() {
        return Ok(reply);
    }
    let display_name = form.display_name.as_deref().map(str::trim).filter(|d| !d.is_empty()).unwrap_or(&form.email).to_string();
    let mut row = AccountRow::password(&form.email, &form.imap_host, form.imap_port, &form.security);
    row.smtp_host = Some(form.smtp_host.clone());
    row.smtp_port = Some(form.smtp_port);
    row.smtp_security = Some(form.smtp_security.clone());
    row.display_name = display_name.clone();
    let id = match insert_new(engine, &row, &Credential::from_password(&form.password), |_, _| Ok(())) {
        Ok(id) => id,
        Err(InsertError::Duplicate) => return Ok(failure(Code::Duplicate, "this account is already added")),
        Err(InsertError::Secret(m) | InsertError::Db(m)) => return Err(internal(m)),
    };
    Ok(json!({
        "ok": true,
        "account": account_json(
            &id,
            &form.email,
            &display_name,
            &form.imap_host,
            form.imap_port as i64,
            &form.security,
            (Some(form.smtp_host.clone()), Some(form.smtp_port as i64), Some(form.smtp_security.clone())),
        ),
    }))
}

/// `mobile.accounts.update {accountId, password, imapHost, imapPort, security, smtpHost?,
/// smtpPort?, smtpSecurity?}` -> `{ok: true, account}` or `{ok: false, code, message}` like `add`:
/// a password IMAP account's password and servers, changed in place. A blank password keeps the
/// stored one (`INVALID` when there is none: a password lost from the secret store needs a new
/// one). The new values sign in to IMAP and SMTP first; only then is the secret stored, the row
/// updated, and the refused-password hold ([`crate::hold`]) and `needsAuth` dropped, and the
/// account gets an INBOX pass and the outbox and replay look at it again.
///
/// The address is the account's key and never changes here. An OAuth account (its provider's
/// sign-in), a Graph account and a JMAP account (session URL and app password or token, its own
/// form) are `INVALID`: removed and added again, as before. Read by hand like `add` ([`read_form`]):
/// no error names the password.
pub(crate) fn update(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let account_id = params.get("accountId").and_then(Value::as_str).ok_or_else(|| RpcError::Invalid("accountId must be a string".into()))?.to_string();
    let row = load_account(engine.shared(), &account_id).map_err(internal)?.ok_or_else(|| RpcError::Invalid("no such account".into()))?;
    if row.kind != "imap" || row.auth != "password" {
        return Err(RpcError::Invalid("only a password IMAP account has a password and servers to change".into()));
    }
    let mut params = params;
    params["email"] = json!(row.email);
    let old_secret = engine.read_secret(&account_id, "the account's credentials", "an account edit").map_err(internal)?;
    if params.get("password").and_then(Value::as_str).is_some_and(str::is_empty) {
        // Blank: the stored password, if the secret store still has one.
        match old_secret.as_deref().map(Credential::parse).and_then(|c| c.password).filter(|p| !p.is_empty()) {
            Some(stored) => params["password"] = json!(stored),
            None => return Ok(failure(Code::Invalid, "password is empty")),
        }
    }
    let form = match Form::from_params(&params) {
        Ok(f) => f,
        Err(reply) => return Ok(reply),
    };
    drop(params);
    if let Err(reply) = form.test_login() {
        return Ok(reply);
    }
    let cred = Credential::from_password(&form.password);
    let secret = cred.to_secret();
    if let Err(e) = engine.secrets().set(&account_id, &secret) {
        return Err(internal(mailvault_core::secret_scrub::scrub(&e, &[form.password.as_str(), secret.as_str()])));
    }
    let written = engine.write(|c| {
        c.execute(
            "UPDATE accounts SET imap_host = ?2, imap_port = ?3, security = ?4, smtp_host = ?5, smtp_port = ?6, smtp_security = ?7,
                                 needs_auth = 0
             WHERE id = ?1",
            rusqlite::params![&account_id, &form.imap_host, form.imap_port as i64, &form.security, &form.smtp_host, form.smtp_port as i64, &form.smtp_security],
        )?;
        crate::hold::forget(c, &account_id)
    });
    if let Err(e) = written {
        // The row still names the old servers: the old secret goes back with it.
        let _ = match &old_secret {
            Some(old) => engine.secrets().set(&account_id, old),
            None => engine.secrets().delete(&account_id),
        };
        return Err(internal(e));
    }
    crate::hold::changed(engine, &account_id);
    Ok(json!({
        "ok": true,
        "account": account_json(
            &account_id,
            &row.email,
            &row.display_name,
            &form.imap_host,
            form.imap_port as i64,
            &form.security,
            (Some(form.smtp_host.clone()), Some(form.smtp_port as i64), Some(form.smtp_security.clone())),
        ),
    }))
}

/// Why [`insert_new`] stored nothing. Every message is free of the account's secrets.
pub(crate) enum InsertError {
    /// The address is already an account (an add that raced past [`email_taken`]).
    Duplicate,
    /// The platform secret store refused the secret.
    Secret(String),
    Db(String),
}

/// The one way a new account is stored, by every add path (the forms, an OAuth sign-in, a JMAP
/// sign-in, an import from the computer): `cred` goes to the secret store first, then `row` (and
/// whatever `extra` writes for the new id) in one write. A row that fails takes the secret back
/// out. Answers the new id.
pub(crate) fn insert_new(
    engine: &Engine,
    row: &AccountRow,
    cred: &Credential,
    extra: impl FnOnce(&rusqlite::Connection, &str) -> rusqlite::Result<()>,
) -> Result<String, InsertError> {
    let id = new_account_id();
    let secret = cred.to_secret();
    if let Err(e) = engine.secrets().set(&id, &secret) {
        let mut all = cred.secrets();
        all.push(secret.as_str());
        return Err(InsertError::Secret(mailvault_core::secret_scrub::scrub(&e, &all)));
    }
    let inserted = engine.write(|c| {
        c.execute(
            "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, smtp_host, smtp_port, smtp_security,
                                   kind, auth, provider, jmap_url, login, needs_auth, created_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, ?15)",
            rusqlite::params![
                &id,
                &row.email,
                &row.display_name,
                &row.imap_host,
                row.imap_port as i64,
                &row.security,
                &row.smtp_host,
                row.smtp_port.map(i64::from),
                &row.smtp_security,
                &row.kind,
                &row.auth,
                &row.provider,
                &row.jmap_url,
                &row.login,
                now_ms(),
            ],
        )?;
        // A Clear covered the accounts it was asked for; a new one downloads.
        crate::offline::unpause(c)?;
        extra(c, &id)
    });
    match inserted {
        Ok(()) => Ok(id),
        Err(e) => {
            // Best effort: if this fails too, the secret is unreferenced and `remove` can never reach
            // it, but nothing reads an id without a row.
            let _ = engine.secrets().delete(&id);
            let text = e.to_string();
            // A second add of the same address that raced past the check.
            if is_unique_violation(&text) {
                Err(InsertError::Duplicate)
            } else {
                Err(InsertError::Db(text))
            }
        }
    }
}

pub(crate) fn is_unique_violation(db_error: &str) -> bool {
    db_error.contains("UNIQUE constraint failed")
}

/// Removing an account is signing out of it (CASA 2.2.1): its secret is deleted, and a grant of
/// MailVault's own Google client is always revoked at Google too; there is no opt-out, and an old
/// `revokeGoogle` field is refused. Google ends the grant per user and client, so MailVault on the
/// user's other devices with that Google account (the computer a transfer came from included) must
/// sign in again; Settings says so.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveParams {
    account_id: String,
}

pub(crate) fn remove(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: RemoveParams = parse(params)?;
    // The picked files its drafts and unsent outbox rows hold, released once the rows are gone.
    let dirs: Vec<String> = engine
        .read(|c| {
            let mut st = c.prepare(
                "SELECT json FROM drafts WHERE account_id = ?1
                 UNION ALL SELECT draft_json FROM outbox WHERE account_id = ?1 AND state != 'sent'",
            )?;
            let rows = st.query_map([&p.account_id], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .map_err(internal)?
        .iter()
        .flat_map(|j| crate::compose::Fields::read(j).dirs())
        .collect();
    // Its archive: ahead of the rows, which name the address its files are under.
    let files = crate::archive::forget_account(engine.shared(), &p.account_id);
    let existed = engine
        .write(|c| {
            for t in PER_ACCOUNT_TABLES {
                c.execute(&format!("DELETE FROM {t} WHERE account_id = ?1"), [&p.account_id])?;
            }
            crate::background::forget(c, &p.account_id)?;
            crate::account_settings::forget(c, &p.account_id)?;
            Ok(c.execute("DELETE FROM accounts WHERE id = ?1", [&p.account_id])? > 0)
        })
        .map_err(internal)?;
    drop(files);
    // Its messages leave the index too (rows first: search shows only rows mobile.db holds).
    crate::search::forget_account(engine.shared(), &p.account_id);
    // And its tags come off its mail (the tags themselves stay).
    crate::tags::forget_account(engine.shared(), &p.account_id);
    // And its field values, and the fields only it could see.
    crate::fields::forget_account(engine.shared(), &p.account_id);
    // And what the deleted-mail bin kept of it.
    crate::bin::forget_account(engine.shared(), &p.account_id);
    engine.shared().jmap.forget(&p.account_id);
    crate::oauth::forget(engine.shared(), &p.account_id);
    // Its offline attachments.
    crate::offline::forget_account(engine.shared(), &p.account_id);
    // Its kept export assets, as its bodies went with its rows.
    crate::remote_asset::forget_account(engine.cache_dir(), &p.account_id);
    crate::outbox::release_dirs(engine.shared(), engine.cache_dir(), &dirs);
    // Its live listener, if it has one, hangs up now rather than at its next failed connect.
    engine.live().stop_account(&p.account_id);
    // Rows first: a failure here leaves a secret for an account that is gone, and repeating the
    // call (which still reaches this line) removes it.
    // Read before the delete: a grant of our own Google client is revoked after it; a
    // Thunderbird-client grant never is (its secret is still deleted).
    let revoke = engine.read_secret(&p.account_id, "the account's credentials", "an account removal (Google sign-out)").ok().flatten().and_then(|raw| revocation_token(&raw));
    engine.secrets().delete(&p.account_id).map_err(internal)?;
    if let Some(token) = revoke {
        spawn_google_revoke(engine, token);
    }
    Ok(json!({ "removed": existed }))
}

/// The waits before each retry of a Google revoke that got no answer or a server error: three
/// retries after the first attempt, then the grant is left to expire at Google.
const REVOKE_RETRY_DELAYS: [std::time::Duration; 3] =
    [std::time::Duration::from_secs(2), std::time::Duration::from_secs(10), std::time::Duration::from_secs(60)];

/// Whether a failed revoke is worth another attempt: no answer (core's "Revoke request failed")
/// or Google down for now (HTTP 5xx, 429). Any other refusal is final. A 200, or a 400
/// `invalid_token` (already revoked), is core's `Ok` and never reaches here.
fn revoke_retryable(error: &str) -> bool {
    if error.starts_with("Revoke request failed") {
        return true;
    }
    error
        .strip_prefix("Revoke refused: HTTP ")
        .and_then(|code| code.trim().parse::<u16>().ok())
        .is_some_and(|code| code >= 500 || code == 429)
}

/// Runs `attempt` until it succeeds, fails for good, or the retries in `delays` run out, waiting
/// with `wait` between attempts. Each outcome goes to `log` with the cause only, never the token.
fn revoke_with_retries(
    delays: &[std::time::Duration],
    mut attempt: impl FnMut() -> Result<(), String>,
    mut wait: impl FnMut(std::time::Duration),
    log: impl Fn(&str),
) -> Result<(), String> {
    let mut tries = 0usize;
    loop {
        tries += 1;
        let error = match attempt() {
            Ok(()) => {
                log(&format!("[accounts] google revoke done (attempt {tries})"));
                return Ok(());
            }
            Err(error) => error,
        };
        match delays.get(tries - 1).filter(|_| revoke_retryable(&error)) {
            Some(delay) => {
                log(&format!("[accounts] google revoke attempt {tries} failed, retrying in {}s: {error}", delay.as_secs()));
                wait(*delay);
            }
            None => {
                log(&format!(
                    "[accounts] google revoke failed after {tries} attempt(s); the account is removed and its secret deleted, the grant stays at Google: {error}"
                ));
                return Err(error);
            }
        }
    }
}

/// Ends the grant at Google (RFC 7009, `https://oauth2.googleapis.com/revoke`) on its own thread,
/// after the secret was deleted. Best effort, off the RPC thread: offline, a Google error or an
/// already revoked grant must not fail a removal. No answer or a server error is retried
/// (`REVOKE_RETRY_DELAYS`). The log lines carry the cause, never the token.
fn spawn_google_revoke(engine: &Engine, token: String) {
    // Read once: every retry answers from the same armed hook, so a retry after a test disarmed
    // it never reaches Google.
    #[cfg(debug_assertions)]
    let hook = revoke_hooks().get(engine.cache_dir()).cloned();
    // Weak: a retry waiting a minute must not keep a closed engine's database open.
    let shared = std::sync::Arc::downgrade(engine.shared());
    std::thread::spawn(move || {
        #[cfg(debug_assertions)]
        const NO_WAITS: [std::time::Duration; 3] = [std::time::Duration::ZERO; 3];
        #[cfg(debug_assertions)]
        let delays: &[std::time::Duration] = if hook.is_some() { &NO_WAITS } else { &REVOKE_RETRY_DELAYS };
        #[cfg(not(debug_assertions))]
        let delays: &[std::time::Duration] = &REVOKE_RETRY_DELAYS;
        let attempt = || {
            #[cfg(debug_assertions)]
            if let Some((tx, answer)) = &hook {
                let _ = tx.send(token.clone());
                return answer.clone();
            }
            crate::net::block_on(mailvault_core::oauth2::revoke_google_token(&token))
        };
        let log = |line: &str| match shared.upgrade() {
            Some(shared) => shared.log(line),
            None => eprintln!("{line}"),
        };
        let _ = revoke_with_retries(delays, attempt, std::thread::sleep, log);
    });
}

#[cfg(debug_assertions)]
type RevokeHook = (std::sync::mpsc::Sender<String>, Result<(), String>);

#[cfg(debug_assertions)]
fn revoke_hooks() -> std::sync::MutexGuard<'static, std::collections::HashMap<std::path::PathBuf, RevokeHook>> {
    static HOOKS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, RevokeHook>>> =
        std::sync::OnceLock::new();
    HOOKS.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
}

#[cfg(debug_assertions)]
impl Engine {
    /// Tests: a Google revoke from this engine's removals sends its token to `sent` and answers
    /// `answer` instead of calling Google (`None`: Google again).
    #[doc(hidden)]
    pub fn set_google_revoke_for_tests(&self, hook: Option<(std::sync::mpsc::Sender<String>, Result<(), String>)>) {
        let dir = self.cache_dir().to_path_buf();
        match hook {
            Some(h) => revoke_hooks().insert(dir, h),
            None => revoke_hooks().remove(&dir),
        };
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevocableParams {
    account_id: String,
}

/// `mobile.accounts.revocable {accountId}` -> `{revocable}`: whether removing the account also
/// ends its grant with Google (a grant of MailVault's own Google client; Thunderbird's is shared
/// and never revoked). Settings asks so the remove question can say so.
pub(crate) fn revocable(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: RevocableParams = parse(params)?;
    let raw = engine.read_secret(&p.account_id, "the account's credentials", "the remove question (Google sign-out)").map_err(internal)?;
    Ok(json!({ "revocable": raw.as_deref().and_then(revocation_token).is_some() }))
}

/// The token to revoke with Google for a stored secret, per core's `google_revocation_token`.
fn revocation_token(raw: &str) -> Option<String> {
    let cred = crate::secrets::Credential::parse(raw);
    mailvault_core::oauth2::google_revocation_token(cred.client_id.as_deref(), cred.refresh.as_deref(), cred.access.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A password, a Thunderbird-client grant or a bare (Plan 2) password revokes nothing; only
    /// core's own-client rule picks a token.
    #[test]
    fn removal_revokes_only_our_own_google_grants() {
        assert_eq!(revocation_token(r#"{"v":1,"password":"p"}"#), None);
        assert_eq!(revocation_token("bare-password"), None);
        let tb = format!(r#"{{"v":1,"refresh":"r","access":"a","clientId":"{}"}}"#, mailvault_core::oauth2::GOOGLE_THUNDERBIRD_CLIENT_ID);
        assert_eq!(revocation_token(&tb), None);
        // Our own client's grant: the refresh token (needs MAILVAULT_GOOGLE_OAUTH_CLIENT_ID at build).
        match mailvault_core::oauth2::own_google_client_id() {
            Some(own) => assert_eq!(
                revocation_token(&format!(r#"{{"v":1,"refresh":"r","access":"a","clientId":"{own}"}}"#)).as_deref(), Some("r")),
            None => eprintln!("OWN_CLIENT_SKIPPED: this build has no own Google client"),
        }
    }

    /// A revoke is retried only while Google gave no answer or a server error, three times at
    /// most, with the waits growing; a 200 or 400 (core's `Ok`) or any other refusal ends it.
    /// The log lines never carry the token.
    #[test]
    fn a_revoke_is_retried_only_on_no_answer_or_a_server_error() {
        assert!(revoke_retryable("Revoke request failed: error sending request: offline"));
        assert!(revoke_retryable("Revoke refused: HTTP 503"));
        assert!(revoke_retryable("Revoke refused: HTTP 429"));
        assert!(!revoke_retryable("Revoke refused: HTTP 401"));
        assert!(!revoke_retryable("something else"));
        assert_eq!(REVOKE_RETRY_DELAYS.map(|d| d.as_secs()), [2, 10, 60]);

        let run = |answers: Vec<Result<(), String>>| {
            let mut answers = answers.into_iter();
            let mut tries = 0;
            let mut waits = Vec::new();
            let lines = std::cell::RefCell::new(Vec::<String>::new());
            let result = revoke_with_retries(
                &REVOKE_RETRY_DELAYS,
                || {
                    tries += 1;
                    answers.next().expect("no attempt past the script")
                },
                |delay| waits.push(delay.as_secs()),
                |line| lines.borrow_mut().push(line.to_string()),
            );
            let lines = lines.into_inner();
            assert_eq!(lines.len(), tries, "one line per attempt");
            assert!(lines.iter().all(|l| !l.contains("synthetic-refresh")), "{lines:?}");
            (result, tries, waits)
        };
        let offline = || Err("Revoke request failed: offline".to_string());
        let down = || Err("Revoke refused: HTTP 503".to_string());

        assert_eq!(run(vec![Ok(())]), (Ok(()), 1, vec![]));
        assert_eq!(run(vec![offline(), down(), Ok(())]), (Ok(()), 3, vec![2, 10]));
        assert_eq!(run(vec![offline(), offline(), offline(), offline()]), (offline(), 4, vec![2, 10, 60]));
        let refused = Err("Revoke refused: HTTP 401".to_string());
        assert_eq!(run(vec![offline(), refused.clone()]), (refused, 2, vec![2]));
    }

    /// Removal is sign-out: there is no opt-out, a `revokeGoogle` field is refused outright.
    #[test]
    fn removal_refuses_a_revoke_google_opt_out() {
        let p: RemoveParams = serde_json::from_value(json!({ "accountId": "a" })).unwrap();
        assert_eq!(p.account_id, "a");
        for refused in [json!({ "accountId": "a", "revokeGoogle": false }), json!({ "accountId": "a", "revokeGoogle": true })] {
            assert!(serde_json::from_value::<RemoveParams>(refused.clone()).is_err(), "{refused}");
        }
    }

    #[test]
    fn auth_failed() {
        assert_eq!(map_error("Login failed for u@example.test: NO [AUTHENTICATIONFAILED] Invalid credentials"), Code::AuthFailed);
        assert_eq!(map_error("XOAUTH2 auth failed for u@x: NO Invalid credentials"), Code::AuthFailed);
    }

    /// A refusal the server marks as temporary (RFC 5530) is no wrong password or token: Gmail's
    /// `NO [UNAVAILABLE] Temporary System Problem` must never hold or park an account.
    #[test]
    fn a_temporary_refusal_is_not_an_auth_failure() {
        for e in [
            "XOAUTH2 auth failed for u@gmail.com: NO [UNAVAILABLE] Temporary System Problem. Try again later.",
            "Login failed for u@example.test: NO [UNAVAILABLE] Server busy",
            "Login failed for u@example.test: NO [INUSE] Mailbox in use",
            "Login failed for u@example.test: NO [LIMIT] Too many connections",
            "Login failed for u@example.test: NO [SERVERBUG] Oops",
            "Login failed for u@gmail.com: NO [ALERT] Too many simultaneous connections. (Failure)",
        ] {
            assert_eq!(map_error(e), Code::HostUnreachable, "{e}");
        }
    }

    /// What core (and the daemon) call throttled or IMAP-off is never a wrong password: the
    /// password hold must not engage on it.
    #[test]
    fn throttles_and_imap_off_are_never_auth_failures() {
        for e in [
            "Login failed for u@gmail.com: NO [ALERT] Too many simultaneous connections. (Failure)",
            "Login failed for u@gmail.com: NO [ALERT] Account exceeded command or bandwidth limits. (Failure)",
            "UID FETCH 42 failed: NO Account exceeded bandwidth limits. (Failure)",
            "XOAUTH2 auth failed for me@outlook.com: no response: code: None, info: Some(\"User is authenticated but not connected.\")",
        ] {
            assert_eq!(map_error(e), Code::HostUnreachable, "{e}");
        }
    }

    #[test]
    fn a_failure_names_imap_turned_off() {
        let off = failure(Code::HostUnreachable, "XOAUTH2 auth failed for me@outlook.com: no response: code: None, info: Some(\"User is authenticated but not connected.\")");
        assert_eq!(off["imapDisabled"], true, "{off}");
        let other = failure(Code::AuthFailed, "Login failed for u@example.test: NO [AUTHENTICATIONFAILED] Invalid credentials");
        assert!(other.get("imapDisabled").is_none(), "{other}");
    }

    #[test]
    fn socket_errors_are_network() {
        for e in [
            "STORE flags failed: io: Software caused connection abort (os error 53)",
            "UID MOVE 1 failed: io: Socket is not connected (os error 57)",
            "SEARCH failed: io: Broken pipe (os error 32)",
            "STORE flags failed: io: Connection reset by peer (os error 54)",
        ] {
            assert_eq!(map_error(e), Code::HostUnreachable, "{e}");
        }
    }

    #[test]
    fn host_unreachable() {
        assert_eq!(map_error("TCP connect to h:993 failed: Connection refused (os error 111)"), Code::HostUnreachable);
        assert_eq!(map_error("DNS resolve failed for h:993: failed to lookup address information"), Code::HostUnreachable);
        assert_eq!(map_error("No IPv4 address found for h"), Code::HostUnreachable);
        assert_eq!(map_error("connection lost while signing in to h: x"), Code::HostUnreachable);
        assert_eq!(map_error("Failed to read server greeting: io"), Code::HostUnreachable);
    }

    #[test]
    fn tls_failed() {
        assert_eq!(map_error("TLS handshake with h failed: certificate has expired"), Code::TlsFailed);
        assert_eq!(map_error("STARTTLS TLS handshake with h failed: x"), Code::TlsFailed);
    }

    #[test]
    fn timeout() {
        assert_eq!(map_error("timed out after 15s"), Code::Timeout);
        assert_eq!(map_error("Login for u@example.test timed out after 30s"), Code::Timeout);
        assert_eq!(map_error("TCP connect to h:993 failed: future timed out"), Code::Timeout);
    }

    #[test]
    fn invalid_is_the_fallback_and_duplicate_is_never_mapped() {
        assert_eq!(map_error("SELECT INBOX failed: weird"), Code::Invalid);
        assert_eq!(map_error("Password missing"), Code::Invalid);
        assert_eq!(Code::Duplicate.as_str(), "DUPLICATE");
    }

    #[test]
    fn ids_are_acc_plus_16_hex_and_differ() {
        let a = new_account_id();
        assert!(a.starts_with("acc_") && a.len() == 20 && a[4..].chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, new_account_id());
    }
}
