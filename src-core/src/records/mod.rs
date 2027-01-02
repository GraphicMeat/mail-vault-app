//! Records archive: proof that archived mail has not changed, how long it is kept, and what was
//! done with it.
//!
//! An account with **Keep records** has `<backup folder>/MailVault records/<email>/log.txt` beside
//! its mail. The app only ever adds lines there. A line is three fields, tab separated: a JSON
//! body, a SHA-256 over the line before's hash and this body (so an edited, removed or inserted
//! line shows), and a seal ([`seal`]) whose key is gone once the line is written (so the computer's
//! later owner cannot write earlier lines again). A hash sent to a timestamp service ([`stamp`])
//! binds even the owner. No app can keep the owner of a computer from changing a file; what this
//! does is make every change visible ([`check`]).
//!
//! With a password ([`keys`]) each mail is encrypted as its own file and each log line too. The
//! computer keeps the log's key, so backups, the lock and the check run without the password; mail
//! opens only with it.
//!
//! [`Records`] is the lock: every place that deletes or replaces a file in the backup folder asks
//! it first (`tests/unit/recordsLock.test.js`).

pub mod check;
pub mod drive;
pub mod export;
pub mod keys;
pub mod seal;
pub mod stamp;

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use chrono::Datelike;
use rand::RngCore;
use serde::{Deserialize, Serialize};

use crate::pgp::StoredKey;
use seal::{sha256, Key};

pub const DIR: &str = "MailVault records";
const LOG: &str = "log.txt";
const META: &str = "archive.json";
const README: &str = "READ ME.txt";
/// The secret key locked with the password, and with the recovery code.
pub const KEY_FILE: &str = "key.asc";
pub const RECOVERY_KEY_FILE: &str = "recovery-key.asc";

/// The log cannot be read on this computer until the password was typed once.
pub const E_LOCKED: &str = "E_RECORDS_LOCKED: This computer needs the archive's password first";
pub const E_CODE: &str = "E_RECORDS_CODE: That is not a recovery code";
pub const E_EXISTS: &str = "E_RECORDS_EXISTS: This account already keeps records here";
pub const E_FILES: &str = "E_RECORDS_FILES: The archive's own files are missing or damaged";
pub const E_YEARS: &str = "E_RECORDS_YEARS: A period is between 0 and 100 years";

/// One mail as the log names it: its folder on the drive and its uid there.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Mail {
    pub folder: String,
    pub uid: u32,
    /// The original message.
    pub sha256: String,
    pub size: u64,
    /// The file on the drive, when that is not the message itself (encrypted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stored: Option<String>,
    /// Unix seconds: what the retention period counts from.
    pub date: i64,
}

impl Mail {
    /// The hash of the file on the drive.
    pub fn file_hash(&self) -> &str {
        self.stored.as_deref().unwrap_or(&self.sha256)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum Event {
    /// The archive begins.
    Opened { archive: String, account: String },
    /// A new seal key begins with this line's own seal. `code`: from a recovery code, with `salt`.
    /// Without one the computer had lost the key, and earlier seals cannot be continued.
    Sealed { salt: String, code: bool },
    Saved { #[serde(flatten)] mail: Mail },
    /// A mail that was on the drive already, with no record of how it got there.
    Found { #[serde(flatten)] mail: Mail },
    /// A copy that no longer matched was written again.
    Repaired { old: String, #[serde(flatten)] mail: Mail },
    /// The file was encrypted. The message in it is the same.
    Encrypted { #[serde(flatten)] mail: Mail },
    /// The folder's mail stands under another name; the folders in it have lines of their own.
    Moved { folder: String, to: String },
    /// One mail has another number, or stands in another folder.
    Renamed { folder: String, uid: u32, to: String, to_uid: u32 },
    Deleted { folder: String, uid: u32, sha256: String },
    /// Somebody asked to delete a mail that is still to be kept.
    Refused { folder: String, uid: u32 },
    RunStarted {},
    RunEnded { ok: bool, saved: usize, failed: usize },
    Failed { folder: String, #[serde(default, skip_serializing_if = "Option::is_none")] uid: Option<u32>, why: String },
    /// `folder` `None`: the whole account. `years` `None` in a folder: as the account.
    Period { folder: Option<String>, years: Option<u32> },
    Hold { on: bool, reason: String },
    Checked { files: usize, changed: usize, missing: usize, unknown: usize, log_ok: bool },
    Exported { filter: String, mails: usize },
    /// A timestamp service signed the hash of line `line`. `token`: DER, base64.
    Stamped { line: u64, token: String },
    /// The archive got a password, or another one.
    Password {},
    /// Keep records was switched on or off.
    Keeping { on: bool },
    /// Every mail on the drive is in the log by now.
    Complete {},
    /// The daily outside timestamp was switched on or off.
    Stamping { on: bool },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Body {
    n: u64,
    /// UTC, RFC 3339.
    at: String,
    #[serde(flatten)]
    event: Event,
}

#[derive(Debug, Clone)]
pub struct Line {
    pub n: u64,
    pub at: String,
    pub event: Event,
    pub hash: String,
    seal: String,
}

/// What is wrong with the log, and at which line of the file (from 1).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Fault {
    pub line: usize,
    /// `changed`: this line or the one before was edited, removed or put in. `unreadable`.
    pub kind: &'static str,
}

#[derive(Debug, Default)]
pub struct Log {
    pub lines: Vec<Line>,
    pub faults: Vec<Fault>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    format: u32,
    archive: String,
    /// The archive's public key, when it has a password.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    public_key: Option<String>,
    /// The log's key, encrypted to `public_key`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    log_key: Option<String>,
}

/// What this computer remembers of an archive, outside the drive.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    n: u64,
    hash: String,
    /// Seals the next line.
    seal_key: String,
    #[serde(default)]
    log_key: Option<String>,
    /// Checked against the drive's, so nobody can put their own key there.
    #[serde(default)]
    fingerprint: Option<String>,
    /// The newest line this computer wrote that the log no longer held.
    #[serde(default)]
    lost: Option<(u64, String)>,
}

/// One writer at a time: a line stands on the one before.
static WRITE: Mutex<()> = Mutex::new(());

fn lock() -> std::sync::MutexGuard<'static, ()> {
    WRITE.lock().unwrap_or_else(|e| e.into_inner())
}

type Played = HashMap<String, (u64, std::sync::Arc<Records>)>;

/// Per archive: the length of its log when it was read, and what it says.
fn played() -> std::sync::MutexGuard<'static, Played> {
    static PLAYED: std::sync::OnceLock<Mutex<Played>> = std::sync::OnceLock::new();
    PLAYED.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rng().fill_bytes(&mut buf);
    seal::hex(&buf)
}

fn now_text() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// The mailbox as the log names it, one spelling on every platform.
pub fn folder_name(mailbox: &str) -> String {
    if cfg!(windows) { mailbox.replace('\\', "/") } else { mailbox.to_string() }
}

fn hash_line(prev: &str, body: &str) -> String {
    sha256(format!("{prev}{body}").as_bytes())
}

fn encrypt_line(key: &Key, line: &str) -> Result<String, String> {
    let mut nonce = [0u8; 24];
    rand::rng().fill_bytes(&mut nonce);
    let sealed = XChaCha20Poly1305::new(key.as_ref().into()).encrypt(XNonce::from_slice(&nonce), line.as_bytes()).map_err(|_| E_FILES)?;
    Ok(format!("~{}", B64.encode([nonce.as_slice(), &sealed].concat())))
}

fn decrypt_line(key: &Key, line: &str) -> Option<String> {
    let bytes = B64.decode(line.strip_prefix('~')?).ok()?;
    let plain = XChaCha20Poly1305::new(key.as_ref().into()).decrypt(XNonce::from_slice(bytes.get(..24)?), &bytes[24..]).ok()?;
    String::from_utf8(plain).ok()
}

/// One account's records on one backup folder.
pub struct Archive {
    pub root: PathBuf,
    pub email: String,
    dir: PathBuf,
    state_path: PathBuf,
    meta: Meta,
}

/// Where an account's records stand. Refuses what is not one plain folder name.
fn records_dir(root: &Path, email: &str) -> Result<PathBuf, String> {
    // The same rule as the mail's own folder: `<root>/<email>/<mailbox>/cur`.
    crate::maildir::mirror_cur(root, email, "INBOX")?;
    Ok(root.join(DIR).join(email))
}

/// Whether `email` keeps records in this backup folder. Cheap: one `stat`.
pub fn exists(root: &Path, email: &str) -> bool {
    records_dir(root, email).is_ok_and(|dir| dir.join(META).exists() || dir.join(LOG).exists())
}

impl Archive {
    /// `None` when the account keeps no records here. An archive whose own files are gone or
    /// damaged is an error, never "none": the lock must not open because a file was deleted.
    pub fn find(app_dir: &Path, root: &Path, email: &str) -> Result<Option<Archive>, String> {
        let dir = records_dir(root, email)?;
        let text = match fs::read(dir.join(META)) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !dir.join(LOG).exists() => return Ok(None),
            Err(_) => return Err(E_FILES.into()),
        };
        let meta: Meta = serde_json::from_slice(&text).map_err(|_| E_FILES)?;
        Self::at(app_dir, root, email, meta).map(Some)
    }

    fn at(app_dir: &Path, root: &Path, email: &str, meta: Meta) -> Result<Archive, String> {
        if meta.format != 1 || meta.archive.len() != 32 || !meta.archive.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(E_FILES.into());
        }
        let state_path = app_dir.join("records").join(format!("{}.json", meta.archive));
        Ok(Archive { root: root.to_path_buf(), email: email.to_string(), dir: records_dir(root, email)?, state_path, meta })
    }

    /// Mail may stand in the backup folder that the log does not know: written outside a run, or a
    /// [`drive::settle`] that was stopped. Kept on this computer, like the head of the log.
    fn mark_unsettled(&self) -> Result<(), String> {
        let mark = self.state_path.with_extension("unsettled");
        if mark.exists() {
            return Ok(());
        }
        let made = mark.parent().map_or(Ok(()), fs::create_dir_all);
        made.and_then(|()| crate::backup::write_durable(&mark, b"")).map_err(|e| crate::fsx::io_failure("records", &e))
    }

    fn is_unsettled(&self) -> bool {
        self.state_path.with_extension("unsettled").exists()
    }

    fn clear_unsettled(&self) {
        let _ = fs::remove_file(self.state_path.with_extension("unsettled"));
    }

    /// Start keeping records. `code` is a recovery code from [`seal::new_code`] that the user has
    /// written down; it is not kept.
    pub fn create(app_dir: &Path, root: &Path, email: &str, code: &str) -> Result<Archive, String> {
        let code = seal::read_code(code).ok_or(E_CODE)?;
        if exists(root, email) {
            return Err(E_EXISTS.into());
        }
        let archive = Self::at(app_dir, root, email, Meta { format: 1, archive: random_hex(16), public_key: None, log_key: None })?;
        fs::create_dir_all(&archive.dir).map_err(|e| format!("records: {e}"))?;
        archive.save_meta()?;
        archive.write_readme()?;
        let _one = lock();
        archive.start_seal(Some(&code), vec![Event::Opened { archive: archive.meta.archive.clone(), account: email.to_string() }], None)?;
        Ok(archive)
    }

    fn save_meta(&self) -> Result<(), String> {
        let text = serde_json::to_vec_pretty(&self.meta).map_err(|e| e.to_string())?;
        crate::fsx::write_durable(&self.dir.join(META), &text).map_err(|e| format!("records: {e}"))
    }

    fn write_readme(&self) -> Result<(), String> {
        let mut text = String::from(
            "This folder belongs to MailVault's records archive.\r\n\r\n\
             log.txt says what was saved, checked, exported and deleted, and when. MailVault only adds lines to it. \
             Each line ends with a SHA-256 hash of the line before's hash followed by this line's text, and a seal. \
             Changing, removing or adding a line by hand breaks the hashes after it.\r\n\r\n\
             Do not edit or delete these files. MailVault can no longer prove anything about the mail without them.\r\n",
        );
        if self.meta.public_key.is_some() {
            text.push_str(
                "\r\nThe mail in this archive is encrypted. To read it without MailVault, use GnuPG (gnupg.org):\r\n\
                 1. gpg --import key.asc (asks for the archive's password), or gpg --import recovery-key.asc (asks for the recovery code, with its dashes)\r\n\
                 2. gpg --output mail.eml --decrypt \"the encrypted file.eml\"\r\n\r\n\
                 Without the password and the recovery code nobody can open the mail, MailVault included.\r\n",
            );
        }
        fs::write(self.dir.join(README), text).map_err(|e| format!("records: {e}"))
    }

    pub fn archive_id(&self) -> &str {
        &self.meta.archive
    }

    pub fn has_password(&self) -> bool {
        self.meta.public_key.is_some()
    }

    fn state(&self) -> Option<State> {
        serde_json::from_slice(&fs::read(&self.state_path).ok()?).ok()
    }

    fn save_state(&self, state: &State) -> Result<(), String> {
        let write = || -> std::io::Result<()> {
            fs::create_dir_all(self.state_path.parent().unwrap_or(Path::new(".")))?;
            crate::fsx::write_atomic(&self.state_path, &serde_json::to_vec(state)?)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&self.state_path, fs::Permissions::from_mode(0o600))?;
            }
            Ok(())
        };
        write().map_err(|e| format!("records: {e}"))
    }

    fn log_key(&self, state: Option<&State>) -> Result<Option<Key>, String> {
        if self.meta.log_key.is_none() {
            return Ok(None);
        }
        state.and_then(|s| s.log_key.as_deref()).and_then(seal::decode).map(Some).ok_or_else(|| E_LOCKED.to_string())
    }

    /// Encrypts new mail for this archive; `None` when it has no password.
    pub fn mail_lock(&self) -> Result<Option<keys::Lock>, String> {
        let Some(public) = &self.meta.public_key else { return Ok(None) };
        let known = self.state().and_then(|s| s.fingerprint);
        if known.is_none() {
            return Err(E_LOCKED.into());
        }
        if known != keys::fingerprint(public) {
            return Err(E_FILES.into());
        }
        keys::Lock::new(public).map(Some)
    }

    /// Whether this computer can write the log, or needs the password first.
    pub fn ready(&self) -> bool {
        self.log_key(self.state().as_ref()).is_ok()
    }

    // ── Reading ──────────────────────────────────────────────────────────────

    // shortcut: the whole log is read each time (about 300 bytes a mail, so 30 MB for 100,000
    // mails); keep an index in app.db if a screen that asks for it gets slow.
    pub fn read(&self) -> Result<Log, String> {
        let text = match fs::read(self.dir.join(LOG)) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(E_FILES.into()),
            Err(e) => return Err(format!("records: {e}")),
        };
        Ok(parse(&text, self.log_key(self.state().as_ref())?.as_ref()))
    }

    /// The log played back. Kept in memory and brought up to date by every line this app writes:
    /// a deletion asks for it each time.
    pub fn records(&self) -> Result<std::sync::Arc<Records>, String> {
        let len = fs::metadata(self.dir.join(LOG)).map_err(|_| E_FILES)?.len();
        if let Some((_, records)) = played().get(&self.meta.archive).filter(|(known, _)| *known == len) {
            return Ok(records.clone());
        }
        let records = std::sync::Arc::new(Records::of(&self.read()?));
        played().insert(self.meta.archive.clone(), (len, records.clone()));
        Ok(records)
    }

    /// The newest check's report, kept on this computer for the screen and the next export.
    pub fn last_report(&self) -> Option<serde_json::Value> {
        serde_json::from_slice(&fs::read(self.state_path.with_extension("report.json")).ok()?).ok()
    }

    pub fn keep_report(&self, report: &check::Report) -> Result<(), String> {
        let mut report = serde_json::to_value(report).map_err(|e| e.to_string())?;
        report["at"] = now_text().into();
        crate::fsx::write_atomic(&self.state_path.with_extension("report.json"), report.to_string().as_bytes()).map_err(|e| format!("records: {e}"))
    }

    // ── Writing ──────────────────────────────────────────────────────────────

    /// Add one line per event, on disk when this returns.
    pub fn append(&self, events: &[Event]) -> Result<(), String> {
        if events.is_empty() {
            return Ok(());
        }
        let _one = lock();
        let state = self.state();
        let log_key = self.log_key(state.as_ref())?;
        let (tail, torn) = self.tail(log_key.as_ref())?;
        let Some(mut state) = state else {
            // A new computer, or a new installation.
            return self.start_seal(None, events.to_vec(), None);
        };
        // A run that was cut between the log and this file: lines sealed with the keys this
        // computer still holds are its own.
        if let Some(seal_key) = seal::decode(&state.seal_key) {
            let mut key = seal_key;
            let known = state.n;
            for line in tail.iter().filter(|l| l.n > known) {
                if line.n != state.n + 1 || line.seal != seal::seal(&key, &line.hash) {
                    break;
                }
                key = seal::next(&key);
                (state.n, state.hash, state.seal_key) = (line.n, line.hash.clone(), seal::encode(&key));
            }
        }
        if tail.last().map(|l| (l.n, l.hash.as_str())) != Some((state.n, state.hash.as_str())) {
            // Another computer wrote here since, or the log was cut or replaced. The check tells
            // which: it looks for the line this computer remembers.
            let lost = state.lost.clone().or_else(|| (state.n > 0).then(|| (state.n, state.hash.clone())));
            return self.start_seal(None, events.to_vec(), lost);
        }
        self.write(&mut state, log_key.as_ref(), events, torn)
    }

    /// The last lines of the log, and whether the file ends in the middle of one.
    fn tail(&self, log_key: Option<&Key>) -> Result<(Vec<Line>, bool), String> {
        use std::io::{Read, Seek, SeekFrom};
        let read = || -> std::io::Result<(Vec<u8>, bool)> {
            let mut file = match fs::File::open(self.dir.join(LOG)) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), true)),
                other => other?,
            };
            let len = file.metadata()?.len();
            // One append is at most a batch of mails or one timestamp, far below this.
            let from = len.saturating_sub(4 << 20);
            file.seek(SeekFrom::Start(from))?;
            let mut buf = Vec::new();
            file.read_to_end(&mut buf)?;
            Ok((buf, from == 0))
        };
        let (mut buf, whole) = read().map_err(|e| format!("records: {e}"))?;
        if !whole {
            let start = buf.iter().position(|b| *b == b'\n').map_or(buf.len(), |i| i + 1);
            buf.drain(..start);
        }
        let torn = buf.last().is_some_and(|b| *b != b'\n');
        let lines = buf.split(|b| *b == b'\n').filter_map(|l| parse_line(l, log_key)).map(|(body, _, hash, seal)| Line { n: body.n, at: body.at, event: body.event, hash, seal }).collect();
        Ok((lines, torn))
    }

    /// A new seal key from here on: the log goes on after its last readable line.
    fn start_seal(&self, code: Option<&str>, mut events: Vec<Event>, lost: Option<(u64, String)>) -> Result<(), String> {
        let old = self.state();
        let log_key = self.log_key(old.as_ref())?;
        let (tail, torn) = self.tail(log_key.as_ref())?;
        let salt = random_hex(16);
        let key = code.map_or_else(seal::random_key, |code| seal::first_key(code, &salt));
        let mut state = State {
            n: tail.last().map_or(0, |l| l.n),
            hash: tail.last().map_or(String::new(), |l| l.hash.clone()),
            seal_key: seal::encode(&key),
            log_key: old.as_ref().and_then(|s| s.log_key.clone()),
            fingerprint: old.as_ref().and_then(|s| s.fingerprint.clone()),
            lost,
        };
        events.insert(0, Event::Sealed { salt, code: code.is_some() });
        // A line stands for "opened" first when the log is new.
        if state.n == 0 && events.len() > 1 && matches!(events[1], Event::Opened { .. }) {
            events.swap(0, 1);
        }
        self.write(&mut state, log_key.as_ref(), &events, torn)
    }

    fn write(&self, state: &mut State, log_key: Option<&Key>, events: &[Event], torn: bool) -> Result<(), String> {
        let mut key = seal::decode(&state.seal_key).ok_or(E_FILES)?;
        let mut out = String::new();
        if torn {
            out.push('\n');
        }
        let at = now_text();
        let mut lines = Vec::with_capacity(events.len());
        for event in events {
            let body = serde_json::to_string(&Body { n: state.n + 1, at: at.clone(), event: event.clone() }).map_err(|e| e.to_string())?;
            let hash = hash_line(&state.hash, &body);
            let line = format!("{body}\t{hash}\t{}", seal::seal(&key, &hash));
            out.push_str(&match log_key {
                Some(key) => encrypt_line(key, &line)?,
                None => line,
            });
            out.push('\n');
            key = seal::next(&key);
            (state.n, state.hash) = (state.n + 1, hash);
            lines.push(Line { n: state.n, at: at.clone(), event: event.clone(), hash: state.hash.clone(), seal: String::new() });
        }
        state.seal_key = seal::encode(&key);
        let append = || -> std::io::Result<u64> {
            let mut file = fs::OpenOptions::new().create(true).append(true).open(self.dir.join(LOG))?;
            let before = file.metadata()?.len();
            file.write_all(out.as_bytes())?;
            match file.sync_all() {
                Err(e) if !crate::backup::sync_unsupported(&e) => Err(e),
                _ => Ok(before),
            }
        };
        let before = append().map_err(|e| crate::fsx::io_failure("records", &e))?;
        if let Some((len, records)) = played().get_mut(&self.meta.archive).filter(|(len, _)| *len == before) {
            let records = std::sync::Arc::make_mut(records);
            lines.iter().for_each(|line| records.play(line));
            *len += out.len() as u64;
        }
        self.save_state(state)
    }

    /// Start the seals again with a new recovery code, for a user who lost the old one or moved to
    /// a new computer. Earlier lines keep the seals they have. An archive with a password also needs
    /// `secret`, its password or old code: the new code opens the mail and the old one no longer does.
    pub fn new_code(&self, code: &str, secret: Option<&str>) -> Result<(), String> {
        let code = seal::read_code(code).ok_or(E_CODE)?;
        if self.has_password() {
            let key = self.unlock(secret.ok_or(keys::E_PASSWORD)?)?;
            let text = keys::relock(&key, &code)?;
            keys::unlock(&text, &code)?;
            crate::fsx::write_durable(&self.dir.join(RECOVERY_KEY_FILE), text.as_bytes()).map_err(|e| format!("records: {e}"))?;
        }
        let _one = lock();
        let lost = self.state().and_then(|s| s.lost);
        self.start_seal(Some(&code), Vec::new(), lost)
    }

    // ── Password ─────────────────────────────────────────────────────────────

    /// The archive's secret key, unlocked with the password or the recovery code. This computer can
    /// write the log from then on.
    pub fn unlock(&self, secret: &str) -> Result<StoredKey, String> {
        let read = |name: &str| fs::read_to_string(self.dir.join(name)).map_err(|_| E_FILES.to_string());
        let key = match read(KEY_FILE).and_then(|k| keys::unlock(&k, secret)) {
            Ok(key) => key,
            Err(e) => {
                let Some(code) = seal::read_code(secret) else { return Err(e) };
                keys::unlock(&read(RECOVERY_KEY_FILE)?, &code)?
            }
        };
        let public = self.meta.public_key.as_deref().and_then(keys::fingerprint);
        if public.is_none() || crate::pgp::key_info(&key.armored).ok().map(|i| i.fingerprint) != public {
            return Err(E_FILES.into());
        }
        if !self.ready() {
            let _one = lock();
            let wrapped = self.meta.log_key.as_deref().ok_or(E_FILES)?;
            let log_key: Key = zeroize::Zeroizing::new(keys::unwrap_secret(wrapped, &key)?.try_into().map_err(|_| E_FILES)?);
            let text = fs::read(self.dir.join(LOG)).map_err(|_| E_FILES)?;
            let last = parse(&text, Some(&log_key)).lines.pop();
            // No seal key here: the next line starts a new one, because `n` can never match.
            self.save_state(&State { n: 0, hash: String::new(), seal_key: seal::encode(&seal::random_key()), log_key: Some(seal::encode(&log_key)), fingerprint: public, lost: None })?;
            if last.is_none() {
                return Err(E_FILES.into());
            }
        }
        Ok(key)
    }

    /// Give the archive a password. The mail already in it is encrypted by [`Archive::encrypt_file`],
    /// one at a time; new mail is from now on. `code`: a fresh recovery code, which opens the mail
    /// as well as the password does and starts the seals anew.
    pub fn set_password(&mut self, password: &str, code: &str) -> Result<(), String> {
        let code = seal::read_code(code).ok_or(E_CODE)?;
        if self.has_password() {
            return Err(E_EXISTS.into());
        }
        let _one = lock();
        let pair = keys::generate(&self.email, password, &code)?;
        let log_key = seal::random_key();
        let write = |name: &str, text: &str| crate::fsx::write_durable(&self.dir.join(name), text.as_bytes()).map_err(|e| format!("records: {e}"));
        // The keys are on the drive, and open, before anything is encrypted with them.
        write(KEY_FILE, &pair.by_password)?;
        write(RECOVERY_KEY_FILE, &pair.by_code)?;
        for (name, secret) in [(KEY_FILE, password), (RECOVERY_KEY_FILE, code.as_str())] {
            keys::unlock(&fs::read_to_string(self.dir.join(name)).map_err(|_| E_FILES)?, secret)?;
        }
        // Lines written so far are the same lines in another wrapping: their hashes stand.
        let text = fs::read_to_string(self.dir.join(LOG)).map_err(|_| E_FILES)?;
        let mut wrapped = String::with_capacity(text.len() * 3 / 2);
        for line in text.lines().filter(|l| !l.is_empty()) {
            wrapped.push_str(&encrypt_line(&log_key, line)?);
            wrapped.push('\n');
        }
        let lock_to = keys::Lock::new(&pair.public)?;
        self.meta.log_key = Some(lock_to.wrap_secret(log_key.as_ref())?);
        self.meta.public_key = Some(pair.public.clone());
        // Plain lines stay readable when a log key is known, so a cut between these steps leaves a
        // log that reads: state, then the archive's description, then the log itself.
        let mut state = self.state().ok_or(E_FILES)?;
        state.log_key = Some(seal::encode(&log_key));
        state.fingerprint = keys::fingerprint(&pair.public);
        self.save_state(&state)?;
        self.save_meta()?;
        crate::fsx::write_durable(&self.dir.join(LOG), wrapped.as_bytes()).map_err(|e| format!("records: {e}"))?;
        self.write_readme()?;
        self.start_seal(Some(&code), vec![Event::Password {}], state.lost)
    }

    pub fn change_password(&self, old: &str, new: &str) -> Result<(), String> {
        let key = self.unlock(old)?;
        let text = keys::relock(&key, new)?;
        keys::unlock(&text, new)?;
        crate::fsx::write_durable(&self.dir.join(KEY_FILE), text.as_bytes()).map_err(|e| format!("records: {e}"))?;
        self.append(&[Event::Password {}])
    }

    /// Encrypt one mail that is in the archive in the clear. The new file is read back before it
    /// takes the old one's place. `false`: it was encrypted already.
    pub fn encrypt_file(&self, lock: &keys::Lock, mail: &Mail, path: &Path) -> Result<bool, String> {
        let raw = fs::read(path).map_err(|e| format!("records: {e}"))?;
        if let Some(outside) = keys::outside(&raw) {
            // Encrypted, and the app was stopped before it said so.
            if mail.stored.is_none() && outside.sha256 == mail.sha256 {
                self.append(&[Event::Encrypted { mail: Mail { stored: Some(sha256(&raw)), ..mail.clone() } }])?;
            }
            return Ok(false);
        }
        if sha256(&raw) != mail.sha256 {
            return Err(check::E_CHANGED.into());
        }
        let file = lock.wrap(&raw)?;
        let stored = sha256(&file);
        crate::fsx::write_durable(path, &file).map_err(|e| crate::fsx::io_failure("records", &e))?;
        if fs::read(path).map(|b| sha256(&b)).ok().as_deref() != Some(stored.as_str()) {
            // The original is still in memory: put it back rather than leave a copy nobody can prove.
            let _ = crate::fsx::write_durable(path, &raw);
            return Err(E_FILES.into());
        }
        self.append(&[Event::Encrypted { mail: Mail { stored: Some(stored), ..mail.clone() } }])?;
        Ok(true)
    }

    /// Log a mail that is in the archive now. `raw`: the original message; `file`: what is on the
    /// drive, when that is something else.
    pub fn describe(folder: &str, uid: u32, raw: &[u8], file: Option<&[u8]>) -> Mail {
        Mail { folder: folder_name(folder), uid, sha256: sha256(raw), size: raw.len() as u64, stored: file.filter(|f| *f != raw).map(sha256), date: mail_date(raw).unwrap_or_else(crate::clock::now_secs) }
    }
}

/// The log as a screen and a table file show it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Wanted {
    /// Event names; none is all.
    pub events: Vec<String>,
    /// `YYYY-MM-DD`, both days included.
    pub from: Option<String>,
    pub to: Option<String>,
}

impl Log {
    /// Each line as one JSON object: `n`, `at`, `event` and what the event says. Newest first.
    pub fn rows(&self, wanted: &Wanted) -> Vec<serde_json::Value> {
        let day = |at: &str| at.get(..10).unwrap_or_default().to_string();
        self.lines
            .iter()
            .rev()
            .filter(|l| wanted.from.as_ref().is_none_or(|from| day(&l.at) >= *from) && wanted.to.as_ref().is_none_or(|to| day(&l.at) <= *to))
            .filter_map(|l| {
                let mut row = serde_json::to_value(&l.event).ok()?;
                let named = row["event"].as_str().is_some_and(|name| wanted.events.is_empty() || wanted.events.iter().any(|e| e == name));
                (row["n"], row["at"]) = (l.n.into(), l.at.clone().into());
                named.then_some(row)
            })
            .collect()
    }

    /// The same as a table, oldest first, for a spreadsheet.
    pub fn table(&self, wanted: &Wanted) -> String {
        let mut csv = String::from("\u{feff}line,time (UTC),event,folder,number,sha256,details\r\n");
        for mut row in self.rows(wanted).into_iter().rev() {
            let mut cell = |name: &str| match row.as_object_mut().and_then(|r| r.remove(name)) {
                None | Some(serde_json::Value::Null) => String::new(),
                Some(serde_json::Value::String(text)) => text,
                Some(other) => other.to_string(),
            };
            let cells = ["n", "at", "event", "folder", "uid", "sha256"].map(&mut cell);
            let rest = row.as_object().filter(|r| !r.is_empty()).map(|_| row.to_string()).unwrap_or_default();
            csv.push_str(&cells.iter().chain([&rest]).map(|c| export::field(c)).collect::<Vec<_>>().join(","));
            csv.push_str("\r\n");
        }
        csv
    }
}

fn parse_line(line: &[u8], log_key: Option<&Key>) -> Option<(Body, String, String, String)> {
    let line = std::str::from_utf8(line).ok()?.trim_end_matches('\r');
    let open;
    let line = if line.starts_with('~') {
        open = decrypt_line(log_key?, line)?;
        open.as_str()
    } else {
        line
    };
    let mut fields = line.rsplitn(3, '\t');
    let (seal, hash, text) = (fields.next()?, fields.next()?, fields.next()?);
    Some((serde_json::from_str(text).ok()?, text.to_string(), hash.to_string(), seal.to_string()))
}

fn parse(text: &[u8], log_key: Option<&Key>) -> Log {
    let mut log = Log::default();
    let mut prev = (0u64, String::new());
    let rows: Vec<&[u8]> = text.split(|b| *b == b'\n').collect();
    let mut unreadable = None;
    for (i, row) in rows.iter().enumerate().filter(|(_, r)| !r.is_empty()) {
        let line = i + 1;
        let Some((body, text, hash, seal)) = parse_line(row, log_key) else {
            unreadable = Some(line);
            continue;
        };
        let follows = body.n == prev.0 + 1 && hash == hash_line(&prev.1, &text);
        match unreadable.take() {
            // A write the power cut: what follows stands on the line before it, so nothing is lost.
            Some(_) if follows => {}
            Some(at) => log.faults.push(Fault { line: at, kind: "unreadable" }),
            None if !follows => log.faults.push(Fault { line, kind: "changed" }),
            None => {}
        }
        prev = (body.n, hash.clone());
        log.lines.push(Line { n: body.n, at: body.at, event: body.event, hash, seal });
    }
    // A last line that ends in the middle is a write in progress or cut; a whole one is damaged.
    if let Some(at) = unreadable.filter(|at| *at < rows.len()) {
        log.faults.push(Fault { line: at, kind: "unreadable" });
    }
    log
}

/// When a message was received or, failing that, written. Unix seconds.
fn mail_date(raw: &[u8]) -> Option<i64> {
    let (headers, _) = mailparse::parse_headers(raw).ok()?;
    let find = |name: &str| headers.iter().find(|h| h.get_key().eq_ignore_ascii_case(name)).map(|h| h.get_value());
    let now = crate::clock::now_secs();
    find("Received")
        .and_then(|r| crate::maildir::header_date_secs(r.rsplit(';').next()?.trim()))
        .or_else(|| crate::maildir::header_date_secs(&find("Date")?))
        // A date in the future would keep a mail longer than anybody meant.
        .map(|d| d.min(now))
}

// ── What is kept, and until when ─────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub struct Kept {
    pub mail: Mail,
    /// The line that names it, for a person to find it by.
    pub line: u64,
    pub at: String,
    pub found: bool,
    /// The longest period that applied to it since it was saved.
    pub years: u32,
}

impl Kept {
    /// The last day it must be kept: the end of the calendar year it arrived in, plus the period.
    /// `None`: no period.
    pub fn until(&self) -> Option<chrono::NaiveDate> {
        if self.years == 0 {
            return None;
        }
        let year = chrono::DateTime::from_timestamp(self.mail.date, 0)?.year();
        chrono::NaiveDate::from_ymd_opt(year + self.years as i32, 12, 31)
    }
}

/// Why a mail may not be deleted.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "why")]
pub enum Refusal {
    Hold,
    Period { until: String },
}

/// The log played back: what the archive holds and the rules on it.
#[derive(Debug, Clone, Default)]
pub struct Records {
    pub kept: HashMap<(String, u32), Kept>,
    /// The account's period, and the folders that have their own.
    pub years: u32,
    pub folder_years: HashMap<String, u32>,
    /// The reason, while a legal hold is on.
    pub hold: Option<String>,
    pub keeping: bool,
    /// Mail whose period was over and that the user deleted: a backup must not fetch it again.
    pub deleted: std::collections::HashSet<(String, u32)>,
    /// Whether the mail that was on the drive when records began is in the log.
    pub settled: bool,
    /// A backup began and never said it ended.
    pub run_open: bool,
    pub stamping: bool,
    /// The newest line, when it was written, and the same of the newest timestamp.
    pub last: Option<(u64, String)>,
    pub stamped: Option<(u64, String)>,
    /// The newest check, and what it found.
    pub checked: Option<(String, bool)>,
}

impl Records {
    pub fn of(log: &Log) -> Records {
        let mut r = Records { keeping: true, ..Default::default() };
        for line in &log.lines {
            r.play(line);
        }
        r
    }

    fn period(&self, folder: &str) -> u32 {
        self.folder_years.get(folder).copied().unwrap_or(self.years)
    }

    fn rename(&mut self, folder: &str, uid: u32, to: &str, to_uid: u32) {
        if let Some(mut kept) = self.kept.remove(&(folder.to_string(), uid)) {
            (kept.mail.folder, kept.mail.uid) = (to.to_string(), to_uid);
            self.kept.insert((to.to_string(), to_uid), kept);
        }
    }

    fn play(&mut self, line: &Line) {
        self.last = Some((line.n, line.at.clone()));
        match &line.event {
            Event::Saved { mail } | Event::Found { mail } | Event::Repaired { mail, .. } | Event::Encrypted { mail } => {
                let key = (mail.folder.clone(), mail.uid);
                let period = self.period(&mail.folder);
                let old = self.kept.get(&key);
                let kept = Kept {
                    line: old.map_or(line.n, |o| o.line),
                    at: old.map_or_else(|| line.at.clone(), |o| o.at.clone()),
                    found: old.map_or(matches!(line.event, Event::Found { .. }), |o| o.found),
                    years: old.map_or(0, |o| o.years).max(period),
                    // The date a period counts from is the first one written down.
                    mail: Mail { date: old.map_or(mail.date, |o| o.mail.date), ..mail.clone() },
                };
                self.deleted.remove(&key);
                self.kept.insert(key, kept);
            }
            Event::Deleted { folder, uid, .. } => {
                let key = (folder.clone(), *uid);
                self.kept.remove(&key);
                self.deleted.insert(key);
            }
            Event::Moved { folder, to } => {
                let moved: Vec<u32> = self.kept.keys().filter(|(f, _)| f == folder).map(|(_, uid)| *uid).collect();
                moved.into_iter().for_each(|uid| self.rename(folder, uid, to, uid));
                // The numbers mean other mail from here on.
                self.deleted.retain(|(f, _)| f != folder);
                if let Some(years) = self.folder_years.get(folder).copied() {
                    self.folder_years.insert(to.clone(), years);
                }
            }
            Event::Renamed { folder, uid, to, to_uid } => self.rename(folder, *uid, to, *to_uid),
            // A longer period covers the mail already here; a shorter one only what comes after.
            Event::Period { folder, years } => {
                match (folder, years) {
                    (None, years) => self.years = years.unwrap_or(0),
                    (Some(folder), Some(years)) => {
                        self.folder_years.insert(folder.clone(), *years);
                    }
                    (Some(folder), None) => {
                        self.folder_years.remove(folder);
                    }
                }
                let (account, own) = (self.years, &self.folder_years);
                for ((folder, _), kept) in &mut self.kept {
                    kept.years = kept.years.max(own.get(folder).copied().unwrap_or(account));
                }
            }
            Event::Hold { on, reason } => self.hold = on.then(|| reason.clone()),
            Event::Keeping { on } => (self.keeping, self.settled) = (*on, false),
            Event::Complete {} => self.settled = true,
            Event::Stamping { on } => self.stamping = *on,
            Event::Stamped { line: about, .. } => self.stamped = Some((*about, line.at.clone())),
            Event::RunStarted {} => self.run_open = true,
            Event::RunEnded { .. } => self.run_open = false,
            Event::Checked { changed, missing, unknown, log_ok, .. } => self.checked = Some((line.at.clone(), *log_ok && changed + missing + unknown == 0)),
            _ => {}
        }
    }

    /// `None`: this mail may be deleted, or is none of the archive's.
    pub fn refuses(&self, folder: &str, uid: u32, today: chrono::NaiveDate) -> Option<Refusal> {
        let kept = self.kept.get(&(folder_name(folder), uid))?;
        if self.hold.is_some() {
            return Some(Refusal::Hold);
        }
        kept.until().filter(|until| *until >= today).map(|until| Refusal::Period { until: until.to_string() })
    }

    /// The mail whose period is over, oldest first. Mail that never had one is not in it.
    pub fn expired(&self, today: chrono::NaiveDate) -> Vec<&Kept> {
        let mut over: Vec<&Kept> = if self.hold.is_some() { Vec::new() } else { self.kept.values().filter(|k| k.until().is_some_and(|u| u < today)).collect() };
        over.sort_by(|a, b| (a.mail.date, a.line).cmp(&(b.mail.date, b.line)));
        over
    }
}

pub fn today() -> chrono::NaiveDate {
    chrono::Utc::now().date_naive()
}

/// The lock, asked before any file in the backup folder is deleted. Loaded once for a batch.
/// `Err` when the account keeps records that cannot be read: then nothing may be deleted.
pub struct Guard {
    archive: Option<(Archive, std::sync::Arc<Records>)>,
}

impl Guard {
    pub fn load(app_dir: &Path, root: &Path, email: &str) -> Result<Guard, String> {
        let archive = match Archive::find(app_dir, root, email)? {
            Some(archive) => {
                let records = archive.records()?;
                Some((archive, records))
            }
            None => None,
        };
        Ok(Guard { archive })
    }

    pub fn knows(&self, mailbox: &str, uid: u32) -> bool {
        self.archive.as_ref().is_some_and(|a| a.1.kept.contains_key(&(folder_name(mailbox), uid)))
    }

    pub fn refuses(&self, mailbox: &str, uid: u32) -> Option<Refusal> {
        self.archive.as_ref()?.1.refuses(mailbox, uid, today())
    }

    /// Write down what is about to be deleted and what was refused. Before the files go: a log that
    /// cannot be written must stop the deletion.
    pub fn note(&self, mailbox: &str, deleted: &[u32], refused: &[u32]) -> Result<(), String> {
        let Some((archive, records)) = &self.archive else { return Ok(()) };
        let folder = folder_name(mailbox);
        let known = |uid: &u32| records.kept.get(&(folder.clone(), *uid));
        let mut events: Vec<Event> = deleted.iter().filter_map(|uid| known(uid).map(|k| Event::Deleted { folder: folder.clone(), uid: *uid, sha256: k.mail.sha256.clone() })).collect();
        events.extend(refused.iter().map(|uid| Event::Refused { folder: folder.clone(), uid: *uid }));
        archive.append(&events)
    }
}

#[cfg(test)]
mod tests;
