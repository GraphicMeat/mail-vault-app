// Account credentials use one native mutation engine across primitive,
// account-save and quiet refreshed-pair writers.
// AI/PGP, gate and watcher behavior stays shared with the existing readers.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use keyring::Entry;
use serde_json::{json, Value};
use tracing::{info, warn};

use crate::account_lifecycle::{PersistenceOwner, RemovalClaim};
use crate::account_workflows::{
    check_deadline, AccountLease, AccountSaveInput, AppliedCredentials, CredentialCompletion,
    CredentialOp, LeaseOwner, MutationFailure,
};
use crate::events::EventBus;
use crate::imap::ImapConfig;
use crate::state::DaemonState;

// Same service/key the app writes to (src-tauri/src/main.rs KEYRING_SERVICE /
// CREDENTIALS_KEY) — must match exactly, it's the same OS keychain entry.
const KEYRING_SERVICE: &str = "com.mailvault.app";
const CREDENTIALS_KEY: &str = "credentials";

/// The one place a keychain entry is opened, so a debug build can stand in
/// for the OS keychain (`MAILVAULT_TEST_KEYCHAIN`, `test_keychain`).
fn open_entry(name: &str) -> keyring::Result<Entry> {
    #[cfg(any(debug_assertions, test))]
    crate::test_keychain::install();
    Entry::new(KEYRING_SERVICE, name)
}

/// A secret of the App Store's Premium (`handlers/premium.rs`), `None` when there is none.
pub(crate) fn premium_secret(name: &str) -> Result<Option<String>, String> {
    let read = match open_entry(name).and_then(|e| e.get_password()) {
        Ok(v) => Ok(Some(v).filter(|v| !v.is_empty())),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    };
    audit_secret_read(name, "Premium from the App Store", read.as_ref().ok().map(|v| v.is_some()));
    read
}

pub(crate) fn set_premium_secret(name: &str, value: &str) -> Result<(), String> {
    open_entry(name).and_then(|e| e.set_password(value)).map_err(|e| e.to_string())
}

/// Same debug-only file bypass as the app's `test_credentials_path()`
/// (src-tauri/src/main.rs) — `MAILVAULT_TEST_CREDENTIALS=<path>` reads the
/// credential blob from that file instead of the OS keychain, so the mini's
/// test harness works without a real keychain populated per-account. A
/// shipped (release) binary ignores it.
#[cfg(debug_assertions)]
fn test_credentials_path() -> Option<PathBuf> {
    std::env::var_os("MAILVAULT_TEST_CREDENTIALS").map(PathBuf::from)
}

#[cfg(not(debug_assertions))]
fn test_credentials_path() -> Option<PathBuf> {
    None
}

// ── Portable: the sealed store on the drive ─────────────────────────────────
//
// A portable copy (`paths::portable_root`) never touches the host keychain:
// every read and write below goes to `<root>/data/credentials.sealed`
// instead. It starts locked each launch; `portable.unlock` holds the
// passphrase and the opened secrets in memory until the daemon exits or
// `portable.lock`.

pub(crate) const E_PORTABLE_LOCKED: &str = "E_PORTABLE_LOCKED";

pub(crate) fn sealed_store_path(root: Option<&std::path::Path>) -> Option<PathBuf> {
    root.map(|r| {
        mailvault_core::paths::portable_data_dir(r).join(mailvault_core::portable::SEALED_FILE)
    })
}

/// This copy's sealed store, `None` in an installed one.
pub(crate) fn sealed() -> Option<&'static SealedStore> {
    #[cfg(test)]
    if let Some(store) = *TEST_SEALED_STORE.lock().unwrap_or_else(|e| e.into_inner()) {
        return Some(store);
    }
    static STORE: std::sync::OnceLock<Option<SealedStore>> = std::sync::OnceLock::new();
    STORE
        .get_or_init(|| {
            sealed_store_path(mailvault_core::paths::portable_root())
                .map(|p| SealedStore::new(p, mailvault_core::transfer::crypto::EXPORT_PARAMS))
        })
        .as_ref()
}

#[cfg(test)]
static TEST_SEALED_STORE: std::sync::Mutex<Option<&'static SealedStore>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
pub(crate) struct TestSealedGuard(pub &'static SealedStore);

#[cfg(test)]
impl TestSealedGuard {
    pub(crate) fn install(path: PathBuf) -> Self {
        let store: &'static SealedStore = Box::leak(Box::new(SealedStore::new(
            path,
            mailvault_core::transfer::crypto::Params {
                m_kib: mailvault_core::transfer::crypto::MIN_M_KIB,
                t: 1,
                p: 1,
            },
        )));
        *TEST_SEALED_STORE.lock().unwrap_or_else(|e| e.into_inner()) = Some(store);
        Self(store)
    }
}

#[cfg(test)]
impl Drop for TestSealedGuard {
    fn drop(&mut self) {
        self.0.lock();
        TEST_SEALED_STORE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }
}

type Opened = (
    zeroize::Zeroizing<String>,
    mailvault_core::portable::Secrets,
);

pub(crate) struct SealedStore {
    path: PathBuf,
    params: mailvault_core::transfer::crypto::Params,
    open: std::sync::Mutex<Option<Opened>>,
}

impl SealedStore {
    pub(crate) fn new(path: PathBuf, params: mailvault_core::transfer::crypto::Params) -> Self {
        Self {
            path,
            params,
            open: std::sync::Mutex::new(None),
        }
    }

    fn opened(&self) -> std::sync::MutexGuard<'_, Option<Opened>> {
        self.open.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn is_locked(&self) -> bool {
        self.opened().is_none()
    }

    pub(crate) fn path(&self) -> &std::path::Path {
        &self.path
    }

    /// A drive with no store yet (never set up, or the file was deleted)
    /// starts an empty one under the first passphrase it is given.
    pub(crate) fn unlock(&self, passphrase: &str) -> Result<(), String> {
        use mailvault_core::portable::{read_sealed, write_sealed, Secrets};
        let secrets = if self.path.exists() {
            read_sealed(&self.path, passphrase)?
        } else {
            write_sealed(&self.path, passphrase, &Secrets::default(), self.params)?;
            Secrets::default()
        };
        *self.opened() = Some((zeroize::Zeroizing::new(passphrase.to_string()), secrets));
        Ok(())
    }

    pub(crate) fn lock(&self) {
        *self.opened() = None;
    }

    pub(crate) fn secrets(&self) -> Result<mailvault_core::portable::Secrets, String> {
        self.opened()
            .as_ref()
            .map(|(_, s)| s.clone())
            .ok_or_else(|| E_PORTABLE_LOCKED.to_string())
    }

    /// Locked refuses: the caller's copy may be the empty one it got while
    /// locked, and sealing that would drop every other account.
    fn update(&self, f: impl FnOnce(&mut mailvault_core::portable::Secrets)) -> Result<(), String> {
        let mut guard = self.opened();
        let Some((passphrase, current)) = guard.as_mut() else {
            return Err(E_PORTABLE_LOCKED.to_string());
        };
        let mut next = current.clone();
        f(&mut next);
        mailvault_core::portable::write_sealed(&self.path, passphrase, &next, self.params)?;
        *current = next;
        Ok(())
    }

    pub(crate) fn set_credentials(&self, blob: HashMap<String, String>) -> Result<(), String> {
        self.update(|s| s.credentials = blob)
    }

    pub(crate) fn set_ai_key(&self, key: Option<String>) -> Result<(), String> {
        self.update(|s| s.ai_endpoint_key = key)
    }

    /// Reads with `old` (so a wrong one changes nothing), reseals with `new`,
    /// and leaves the store unlocked under `new`.
    pub(crate) fn change_passphrase(&self, old: &str, new: &str) -> Result<(), String> {
        let secrets = mailvault_core::portable::read_sealed(&self.path, old)?;
        mailvault_core::portable::write_sealed(&self.path, new, &secrets, self.params)?;
        *self.opened() = Some((zeroize::Zeroizing::new(new.to_string()), secrets));
        Ok(())
    }
}

/// Load the full credentials blob: `{ accountId: JSON-string-of-account }`,
/// same shape `store_credentials`/`get_credentials` read and write.
///
/// `interactive`: whether macOS may show its prompt for this read (see
/// `with_interaction`).
fn load_credentials_blob(interactive: bool) -> Result<HashMap<String, String>, String> {
    let blob = load_credentials_blob_unaudited(interactive);
    audit_secret_read(
        CREDENTIALS_KEY,
        "account sign-in",
        blob.as_ref().ok().map(|entries| !entries.is_empty()),
    );
    blob
}

fn load_credentials_blob_unaudited(interactive: bool) -> Result<HashMap<String, String>, String> {
    if let Some(store) = sealed() {
        return store.secrets().map(|s| s.credentials);
    }
    if let Some(path) = test_credentials_path() {
        let json = std::fs::read_to_string(&path)
            .map_err(|e| format!("failed to read test credentials {:?}: {}", path, e))?;
        return serde_json::from_str(&json)
            .map_err(|e| format!("failed to parse test credentials: {}", e));
    }

    keychain_blob(interactive)?
        .ok_or_else(|| format!("failed to read keychain: {}", keyring::Error::NoEntry))
}

/// The keychain's blob; `None` when nothing was ever stored.
fn keychain_blob(interactive: bool) -> Result<Option<HashMap<String, String>>, String> {
    let entry = open_entry(CREDENTIALS_KEY)
        .map_err(|e| format!("failed to create keyring entry: {}", e))?;
    let Some(json) = read_entry(&entry, CREDENTIALS_KEY, interactive)
        .map_err(|e| format!("failed to read keychain: {}", e))?
    else {
        return Ok(None);
    };
    // Parts of a split blob (Windows) are plain reads: only the primary item
    // feeds the gate.
    let json =
        mailvault_core::keychain::join_secret(
            CREDENTIALS_KEY,
            &json,
            &mut |name| match open_entry(name).and_then(|e| e.get_password()) {
                Ok(value) => Ok(Some(value)),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(e) => Err(e.to_string()),
            },
        )
        .map_err(|e| format!("failed to read keychain: {}", e))?;
    serde_json::from_str(&json)
        .map(Some)
        .map_err(|e| format!("failed to parse credentials: {}", e))
}

/// Every secret this host holds for MailVault, for a portable copy's sealed
/// store. Nothing stored is an empty set; any other failure fails the whole
/// read, because sealing part of the accounts would lose the rest.
pub(crate) async fn read_host_secrets() -> Result<mailvault_core::portable::Secrets, String> {
    let credentials = guarded(
        CREDENTIALS_KEY,
        unshared(|| {
            let read: Result<HashMap<String, String>, String> = match test_credentials_path() {
                Some(path) => match std::fs::read_to_string(&path) {
                    Ok(json) => serde_json::from_str(&json)
                        .map_err(|e| format!("failed to parse test credentials: {e}")),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
                    Err(e) => Err(format!("failed to read test credentials {path:?}: {e}")),
                },
                None => keychain_blob(true).map(Option::unwrap_or_default),
            };
            audit_secret_read(
                CREDENTIALS_KEY,
                "a portable copy",
                read.as_ref().ok().map(|entries| !entries.is_empty()),
            );
            read
        }),
        RETRY_TIMEOUT,
    )
    .await?;
    let ai_endpoint_key = resolve_ai_endpoint_key_guarded().await?;
    Ok(mailvault_core::portable::Secrets {
        credentials,
        ai_endpoint_key,
    })
}

/// `delete_host_secrets` off the async workers, never prompting, under a
/// clock: a keychain that wants a password here must not hang the offload
/// after a copy that already succeeded.
pub(crate) async fn delete_host_secrets_guarded() -> Result<(), String> {
    let delete = tokio::task::spawn_blocking(|| with_interaction(false, delete_host_secrets));
    match tokio::time::timeout(AI_KEY_TIMEOUT, delete).await {
        Ok(Ok(result)) => result,
        Ok(Err(e)) => Err(format!("the keychain delete panicked: {e}")),
        Err(_) => Err(
            "the keychain did not answer in time (it may be locked or waiting on a prompt)"
                .to_string(),
        ),
    }
}

/// After a verified portable copy, when the user asked: the host keeps no
/// MailVault secret. The blob's parts (Windows) go before its primary, so a
/// failure half way leaves a primary that still names what is left.
fn delete_host_secrets() -> Result<(), String> {
    let gone = |r: std::io::Result<()>| match r {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    };
    if let Some(path) = test_credentials_path() {
        gone(std::fs::remove_file(path))?;
        for p in [&PGP_KEYS, &SMIME_KEYS].into_iter().filter_map(KeyList::test_path) {
            gone(std::fs::remove_file(p))?;
        }
        return test_ai_key_path().map_or(Ok(()), |p| gone(std::fs::remove_file(p)));
    }
    let delete =
        |name: &str| match open_entry(name).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("could not remove {name} from the keychain: {e}")),
        };
    let primary = open_entry(CREDENTIALS_KEY)
        .and_then(|e| e.get_password())
        .ok();
    audit_secret_read(CREDENTIALS_KEY, "removing the host's secrets", Some(primary.is_some()));
    let nothing = mailvault_core::keychain::SplitSecret {
        primary: String::new(),
        parts: Vec::new(),
    };
    for part in mailvault_core::keychain::stale_parts(CREDENTIALS_KEY, primary.as_deref(), &nothing)
    {
        delete(&part)?;
    }
    delete(CREDENTIALS_KEY)?;
    for list in [&PGP_KEYS, &SMIME_KEYS] {
        let primary = open_entry(list.entry).and_then(|e| e.get_password()).ok();
        audit_secret_read(list.entry, "removing the host's secrets", Some(primary.is_some()));
        for part in mailvault_core::keychain::stale_parts(list.entry, primary.as_deref(), &nothing) {
            delete(&part)?;
        }
        delete(list.entry)?;
    }
    delete(AI_ENDPOINT_KEY_ENTRY)
}

/// Resolve one account's `ImapConfig` (password / oauth2AccessToken included)
/// from the shared keychain entry, or the `MAILVAULT_TEST_CREDENTIALS` file
/// bypass in debug builds.
/// Test-only: every real caller is async and goes through
/// `resolve_account_credentials_guarded`, because calling this inline would
/// park a runtime worker on a keychain that is locked or prompting — the exact
/// hang the guard exists to prevent.
#[cfg(test)]
fn resolve_account_credentials(account_id: &str) -> Result<ImapConfig, String> {
    account_from_blob(&load_credentials_blob(true)?, account_id)
}

fn account_from_blob(
    credentials: &HashMap<String, String>,
    account_id: &str,
) -> Result<ImapConfig, String> {
    let raw = credentials
        .get(account_id)
        .ok_or_else(|| format!("no credentials found for account {account_id}"))?;
    match serde_json::from_str::<ImapConfig>(raw) {
        Ok(config) => Ok(config),
        Err(error) => {
            // Keep the raw typed parser's refusal of duplicate/malformed fields.
            // Only its missing-host error may describe an accepted Graph record.
            if error.to_string().starts_with("missing field `imapHost`") {
                if let Ok(record) = serde_json::from_str::<Value>(raw) {
                    if record.get("authType").and_then(Value::as_str) == Some("oauth2")
                        && record.get("oauth2Transport").and_then(Value::as_str) == Some("graph")
                        && record.get("imapHost").is_none()
                    {
                        return config_from_record(&record).map_err(|e| {
                            format!("failed to parse credentials for account {account_id}: {e}")
                        });
                    }
                }
            }
            Err(format!(
                "failed to parse credentials for account {account_id}: {error}"
            ))
        }
    }
}

/// Decode a temporary mail config without changing the authoritative record.
/// Graph has no IMAP destination, and accepted Graph records may omit imapHost.
/// Every other transport still requires the stored host field.
pub(crate) fn config_from_record(record: &Value) -> Result<ImapConfig, serde_json::Error> {
    let mut value = record.clone();
    if value.get("oauth2Transport").and_then(Value::as_str) == Some("graph") {
        if let Some(object) = value.as_object_mut() {
            object.entry("imapHost").or_insert_with(|| json!(""));
        }
    }
    serde_json::from_value(value)
}

/// `resolve_account_credentials` off the caller's async thread and under a
/// clock. Every async caller must use this one.
///
/// The read is blocking, so inline in an `async fn` it parks a runtime worker
/// rather than a task — and `sync.watch` is called once per account on every
/// reconnect, so a slow keychain parks several at once and RPC handling
/// wedges, not just sync. Worse, a keychain item whose ACL decides to prompt
/// blocks until somebody answers the dialog; with the daemon started at login
/// nobody is there to, and the wait has no end. A timeout turns that into an
/// error the caller can report instead of a daemon that stopped answering.
///
/// The blob is one keychain item, read by at most one thread at a time (see
/// `SingleFlight`): every account's caller shares that read.
pub async fn resolve_account_credentials_guarded(account_id: &str) -> Result<ImapConfig, String> {
    let blob = guarded(CREDENTIALS_KEY, blob_read(may_prompt()), AI_KEY_TIMEOUT).await?;
    account_from_blob(&blob, account_id)
}

/// Internal provenance captured before reading storage, never persisted or
/// carried in a public RPC record.
#[derive(Clone)]
pub(crate) struct RecordSnapshot {
    pub record: Value,
    pub generation: u64,
}

/// Quiet acknowledgement provenance. Null means a successful absent-record
/// observation only; malformed stored records remain errors.
pub(crate) async fn optional_record_quiet(account_id: &str) -> Result<RecordSnapshot, String> {
    let generation = BLOB_READ.generation();
    let blob = guarded(CREDENTIALS_KEY, raw_read(false, generation), AI_KEY_TIMEOUT).await?;
    let record = match blob.as_ref().and_then(|blob| blob.get(account_id)) {
        None => Value::Null,
        Some(raw) => {
            let record: Value = serde_json::from_str(raw)
                .map_err(|_| "invalid stored credential record".to_string())?;
            if !record.is_object() {
                return Err("invalid stored credential record".to_string());
            }
            record
        }
    };
    Ok(RecordSnapshot { record, generation })
}

/// `resolve_account_credentials_guarded` plus the account's whole stored
/// record, from the same read: the OAuth2 fields `ImapConfig` drops (refresh
/// token, expiry, provider, client) for a caller that refreshes a token
/// itself. The record holds secrets too: never log it.
pub(crate) async fn resolve_account_with_record_guarded(
    account_id: &str,
) -> Result<(ImapConfig, RecordSnapshot), String> {
    let generation = BLOB_READ.generation();
    let blob = guarded(CREDENTIALS_KEY, blob_read(may_prompt()), AI_KEY_TIMEOUT).await?;
    let account = account_from_blob(&blob, account_id)?;
    let record = blob
        .get(account_id)
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or(Value::Null);
    #[cfg(test)]
    crate::oauth_tokens::record_read_finished_for_test(account_id);
    Ok((account, RecordSnapshot { record, generation }))
}

/// `resolve_account_with_record_guarded` that never raises the keychain prompt
/// (see `resolve_account_credentials_quiet`). The record holds secrets: never
/// log it.
pub(crate) async fn resolve_account_with_record_quiet(
    account_id: &str,
) -> Result<(ImapConfig, RecordSnapshot), String> {
    let generation = BLOB_READ.generation();
    let blob = guarded(CREDENTIALS_KEY, blob_read(false), AI_KEY_TIMEOUT).await?;
    let account = account_from_blob(&blob, account_id)?;
    let record = blob
        .get(account_id)
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or(Value::Null);
    #[cfg(test)]
    crate::oauth_tokens::record_read_finished_for_test(account_id);
    Ok((account, RecordSnapshot { record, generation }))
}

/// `resolve_account_credentials_guarded` for background work that must never
/// be what raises the keychain prompt (the eviction worker's daily pass):
/// the read runs with interaction off, so a locked keychain answers an error
/// (and blocks the gate, as any quiet probe does) instead of a dialog. It
/// joins a read already out, interactive or not.
pub async fn resolve_account_credentials_quiet(account_id: &str) -> Result<ImapConfig, String> {
    let blob = guarded(CREDENTIALS_KEY, blob_read(false), AI_KEY_TIMEOUT).await?;
    account_from_blob(&blob, account_id)
}

/// One account's raw record (the JSON the app stored, auth type and host
/// included, secrets too: never log it) read without ever raising a keychain
/// prompt. `ai_gate` uses it to decide whether an account is a Google one when
/// `accounts.json` does not list it.
pub async fn resolve_account_record_quiet(account_id: &str) -> Result<serde_json::Value, String> {
    let blob = guarded(CREDENTIALS_KEY, blob_read(false), AI_KEY_TIMEOUT).await?;
    let raw = blob
        .get(account_id)
        .ok_or_else(|| format!("no credentials found for account {account_id}"))?;
    serde_json::from_str(raw)
        .map_err(|e| format!("failed to parse credentials for account {account_id}: {e}"))
}

/// macOS's password prompt shows once per blocked episode: only a read that
/// finds the gate clear (the one that discovers the problem) may raise it,
/// plus `keychain.retry`, which the user asked for. Every other read while
/// blocked fails fast instead of stacking prompts in the background.
fn may_prompt() -> bool {
    GATE.may_prompt()
}

/// A shared item read under `limit`. Giving up blocks that item as "timeout";
/// the read itself keeps going and settles the item when it returns.
async fn guarded<T>(
    key: &'static str,
    read: impl std::future::Future<Output = Result<T, String>>,
    limit: Duration,
) -> Result<T, String> {
    tokio::time::timeout(limit, read).await.unwrap_or_else(|_| {
        GATE.block(key, "timeout");
        Err(
            "the keychain did not answer in time (it may be locked or waiting on a prompt)"
                .to_string(),
        )
    })
}

#[cfg(test)]
pub(crate) struct TestSharedBlobRead {
    pub path: PathBuf,
    pub gate: std::sync::Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    pub captured: std::sync::Mutex<Option<std::sync::mpsc::Sender<()>>>,
    pub finished: std::sync::Mutex<Option<std::sync::mpsc::Sender<()>>>,
    pub joined: std::sync::Mutex<Option<std::sync::mpsc::Sender<()>>>,
    pub starts: std::sync::atomic::AtomicUsize,
    pub active: std::sync::atomic::AtomicUsize,
    pub max_active: std::sync::atomic::AtomicUsize,
}

#[cfg(test)]
impl TestSharedBlobRead {
    fn load(&self) -> Result<Option<HashMap<String, String>>, String> {
        use std::sync::atomic::Ordering::SeqCst;
        self.starts.fetch_add(1, SeqCst);
        let active = self.active.fetch_add(1, SeqCst) + 1;
        self.max_active.fetch_max(active, SeqCst);
        struct Finish<'a>(
            &'a std::sync::atomic::AtomicUsize,
            Option<std::sync::mpsc::Sender<()>>,
        );
        impl Drop for Finish<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, SeqCst);
                if let Some(done) = self.1.take() {
                    let _ = done.send(());
                }
            }
        }
        let gate = self.gate.lock().unwrap_or_else(|e| e.into_inner()).take();
        let done = if gate.is_some() {
            self.finished
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
        } else {
            None
        };
        let _finish = Finish(&self.active, done);
        // The path is captured at fixture installation. Never consult env or
        // fall through to Entry, even if a caller unwinds while this is parked.
        let result = match std::fs::read_to_string(&self.path) {
            Ok(raw) => serde_json::from_str(&raw)
                .map(Some)
                .map_err(|_| "invalid synthetic credential blob".to_string()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err("synthetic credential read failed".to_string()),
        };
        if let Some(gate) = gate {
            if let Some(captured) = self
                .captured
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = captured.send(());
            }
            let _ = gate.recv();
        }
        result
    }
}

#[cfg(test)]
pub(crate) static TEST_SHARED_BLOB_READ: std::sync::Mutex<Option<Arc<TestSharedBlobRead>>> =
    std::sync::Mutex::new(None);

/// Synthetic OS-backend boundary. Captured Arcs never fall through to keyring,
/// including when a parked task outlives the fixture's installed hook.
#[cfg(test)]
pub(crate) struct TestKeychainBackend {
    pub shared: Arc<TestSharedBlobRead>,
    pub modes: std::sync::Mutex<Vec<(&'static str, bool)>>,
    pub denied: std::sync::atomic::AtomicBool,
    pub fail_write: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
static TEST_KEYCHAIN_BACKEND: std::sync::Mutex<Option<Arc<TestKeychainBackend>>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
pub(crate) struct TestKeychainGuard(pub Arc<TestKeychainBackend>);

#[cfg(test)]
impl TestKeychainGuard {
    pub(crate) fn install(path: PathBuf) -> Self {
        // A timed-out synthetic read may leave the process-wide gate blocked.
        // Each fixture owns a fresh backend and starts with a readable key.
        GATE.clear(CREDENTIALS_KEY);
        let backend = Arc::new(TestKeychainBackend {
            shared: Arc::new(TestSharedBlobRead {
                path,
                gate: Default::default(),
                captured: Default::default(),
                finished: Default::default(),
                joined: Default::default(),
                starts: 0.into(),
                active: 0.into(),
                max_active: 0.into(),
            }),
            modes: Default::default(),
            denied: false.into(),
            fail_write: false.into(),
        });
        *TEST_KEYCHAIN_BACKEND
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&backend));
        Self(backend)
    }
}

#[cfg(test)]
impl Drop for TestKeychainGuard {
    fn drop(&mut self) {
        TEST_KEYCHAIN_BACKEND
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }
}

// Pause the actual write callback after the macOS interaction lock, while
// the installed synthetic backend guarantees no real keyring call.
#[cfg(test)]
static TEST_KEYCHAIN_ENTRY: std::sync::Mutex<
    Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>,
> = std::sync::Mutex::new(None);
#[cfg(all(test, target_os = "macos"))]
pub(crate) struct TestKeychainEntryPause {
    release: Option<std::sync::mpsc::Sender<()>>,
    entered: std::sync::mpsc::Receiver<()>,
}
#[cfg(all(test, target_os = "macos"))]
impl TestKeychainEntryPause {
    pub(crate) fn arm() -> Self {
        let (release, gate) = std::sync::mpsc::channel();
        let (entered, notice) = std::sync::mpsc::channel();
        *TEST_KEYCHAIN_ENTRY.lock().unwrap() = Some((entered, gate));
        Self {
            release: Some(release),
            entered: notice,
        }
    }
    pub(crate) fn entered(&self) {
        self.entered
            .recv_timeout(Duration::from_secs(5))
            .expect("actual post-interaction write entry");
    }
    pub(crate) fn release(&mut self) {
        self.release.take();
    }
}
#[cfg(all(test, target_os = "macos"))]
impl Drop for TestKeychainEntryPause {
    fn drop(&mut self) {
        self.release.take();
        TEST_KEYCHAIN_ENTRY
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }
}
#[cfg(test)]
fn test_pause_keychain_entry() {
    let gate = TEST_KEYCHAIN_ENTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if let Some((entered, gate)) = gate {
        let _ = entered.send(());
        let _ = gate.recv();
    }
}

#[cfg(test)]
fn test_keychain_backend() -> Option<Arc<TestKeychainBackend>> {
    let path = test_credentials_path()?;
    TEST_KEYCHAIN_BACKEND
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .filter(|b| b.shared.path == path)
        .cloned()
}

#[cfg(test)]
impl TestKeychainBackend {
    fn load(&self, interactive: bool) -> Result<Option<HashMap<String, String>>, String> {
        self.modes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(("read", interactive));
        if self.denied.load(std::sync::atomic::Ordering::SeqCst) {
            return Err("synthetic credential read refused".to_string());
        }
        self.shared.load()
    }

    fn write(&self, json: &str, interactive: bool) -> Result<(), String> {
        self.modes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(("write", interactive));
        test_pause_write();
        if self.fail_write.load(std::sync::atomic::Ordering::SeqCst) {
            return Err("synthetic credential write refused".to_string());
        }
        mailvault_core::fsx::write_atomic(&self.shared.path, json.as_bytes())
            .map_err(|_| "synthetic credential write failed".to_string())
    }
}

#[cfg(test)]
fn test_shared_blob_read() -> Option<Arc<TestSharedBlobRead>> {
    let path = test_credentials_path()?;
    TEST_SHARED_BLOB_READ
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .filter(|test| test.path == path)
        .cloned()
}

#[cfg(test)]
fn test_blob_join(flight: usize) {
    if flight != &BLOB_READ as *const _ as usize {
        return;
    }
    if let Some(test) = TEST_SHARED_BLOB_READ
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        if let Some(joined) = test.joined.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = joined.send(());
        }
    }
}

#[cfg(test)]
pub(crate) struct TestTaskDrain(pub std::sync::mpsc::Receiver<()>);
#[cfg(test)]
impl Drop for TestTaskDrain {
    fn drop(&mut self) {
        if self.0.recv_timeout(Duration::from_secs(5)).is_err() {
            eprintln!("credential reader did not drain; refusing fixture teardown");
            std::process::abort();
        }
    }
}

#[cfg(test)]
pub(crate) struct TestTaskDone(pub std::sync::mpsc::Sender<()>);

#[cfg(test)]
impl Drop for TestTaskDone {
    fn drop(&mut self) {
        let _ = self.0.send(());
    }
}

fn blob_read(interactive: bool) -> BoxFuture<'static, Result<HashMap<String, String>, String>> {
    let since = BLOB_READ.generation();
    // The debug file bypass cannot hang on a prompt, and tests point it at
    // different files: its read is never shared with anyone else's.
    #[cfg(test)]
    let shared_test = test_shared_blob_read();
    #[cfg(test)]
    let synthetic = test_keychain_backend();
    let unshared_debug = test_credentials_path().is_some();
    #[cfg(test)]
    let unshared_debug = unshared_debug && shared_test.is_none() && synthetic.is_none();
    if unshared_debug {
        return unshared(move || load_credentials_blob(interactive)).boxed();
    }
    BLOB_READ
        .read_since(since, interactive, move |interactive| {
            #[cfg(test)]
            if sealed().is_some() {
                return load_blob_raw(interactive);
            }
            #[cfg(test)]
            if let Some(backend) = synthetic {
                return backend.load(interactive);
            }
            #[cfg(test)]
            if let Some(test) = shared_test {
                return test.load();
            }
            load_blob_raw(interactive)
        })
        .map(|r| {
            r.and_then(|blob| {
                blob.ok_or_else(|| format!("failed to read keychain: {}", keyring::Error::NoEntry))
            })
        })
        .boxed()
}

/// The blob as stored, `None` when nothing ever was: sealed store, then the
/// debug file bypass, then the keychain, the precedence `store_credentials`
/// keeps. Every other failure is an `Err`, never an empty blob, because the
/// writers below start from what this answers.
fn load_blob_raw(interactive: bool) -> Result<Option<HashMap<String, String>>, String> {
    let blob = load_blob_source(interactive);
    audit_blob_read(&blob);
    blob
}

/// Every credential read is counted here; Standard logs write each kind of
/// read once per window plus a count of its repeats, Verbose logs write every
/// read (`mailvault_core::credential_audit`).
static AUDIT: mailvault_core::credential_audit::Tally = mailvault_core::credential_audit::Tally::new();

fn audit(what: &str) {
    for line in mailvault_core::credential_audit::lines(&AUDIT, what, mailvault_core::log_redact::is_verbose()) {
        info!("{line}");
    }
}

/// The repeats counted since the last summary, for shutdown.
pub(crate) fn flush_audit() {
    for line in AUDIT.flush(std::time::Instant::now()) {
        info!("{line}");
    }
}

/// Access audit for the credential store (passwords and OAuth tokens): one
/// count per real read of the store, never per cached answer. It names the
/// outcome and how many entries came back, never an entry's key or value.
fn audit_blob_read(blob: &Result<Option<HashMap<String, String>>, String>) {
    match blob {
        Ok(Some(entries)) => audit(&format!("credential store read by the daemon, {} entries", entries.len())),
        Ok(None) => audit("credential store read by the daemon, empty"),
        Err(_) => audit("credential store read by the daemon, refused"),
    }
}

/// Access audit for every other read of a stored secret (the AI key, the
/// OpenPGP keys, a portable copy's or a writer's re-read of the account
/// store): one line naming the item, why it was read and the outcome
/// (`Some(true)` found, `Some(false)` nothing stored, `None` refused or
/// unreadable). Never a value, never an entry's key.
fn audit_secret_read(item: &str, purpose: &str, found: Option<bool>) {
    let outcome = match found {
        Some(true) => "found",
        Some(false) => "empty",
        None => "refused",
    };
    audit(&format!("{item} read by the daemon for {purpose}, {outcome}"));
}

fn audit_found<T, E>(result: &Result<Option<T>, E>) -> Option<bool> {
    result.as_ref().ok().map(Option::is_some)
}

fn load_blob_source(interactive: bool) -> Result<Option<HashMap<String, String>>, String> {
    if let Some(store) = sealed() {
        return store.secrets().map(|s| Some(s.credentials));
    }
    if let Some(path) = test_credentials_path() {
        return match std::fs::read_to_string(&path) {
            Ok(json) => serde_json::from_str(&json)
                .map(Some)
                .map_err(|_| "failed to parse test credentials".to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("failed to read test credentials: {}", e.kind())),
        };
    }
    keychain_blob(interactive)
}

/// Test fixtures that write the blob outside `change_credentials` must bump
/// this generation: a read already out may predate that fixture write.
#[cfg(test)]
pub(crate) fn blob_written_elsewhere() {
    BLOB_READ.bump();
}

/// `load_blob_raw` started no earlier than write generation `since` (see
/// `SingleFlight::read_since`).
fn raw_read(
    interactive: bool,
    since: u64,
) -> BoxFuture<'static, Result<Option<HashMap<String, String>>, String>> {
    #[cfg(test)]
    let synthetic = test_keychain_backend();
    #[cfg(test)]
    let shared_test = test_shared_blob_read();
    let unshared_debug = test_credentials_path().is_some();
    #[cfg(test)]
    let unshared_debug = unshared_debug && synthetic.is_none() && shared_test.is_none();
    if unshared_debug {
        return unshared(move || load_blob_raw(interactive)).boxed();
    }
    BLOB_READ
        .read_since(since, interactive, move |interactive| {
            #[cfg(test)]
            if sealed().is_some() {
                return load_blob_raw(interactive);
            }
            #[cfg(test)]
            if let Some(backend) = synthetic {
                return backend.load(interactive);
            }
            #[cfg(test)]
            if let Some(test) = shared_test {
                return test.load();
            }
            load_blob_raw(interactive)
        })
        .boxed()
}

fn ai_key_read(interactive: bool) -> BoxFuture<'static, Result<Option<String>, String>> {
    if test_ai_key_path().is_some() {
        return unshared(move || resolve_ai_endpoint_key(interactive)).boxed();
    }
    AI_KEY_READ
        .read(interactive, resolve_ai_endpoint_key)
        .boxed()
}

// ── Single-flight item reads ────────────────────────────────────────────────

use futures::future::BoxFuture;
use futures::FutureExt;

type SharedRead<T> = futures::future::Shared<BoxFuture<'static, Result<T, String>>>;

static BLOB_READ: SingleFlight<Option<HashMap<String, String>>> = SingleFlight::new();
static AI_KEY_READ: SingleFlight<Option<String>> = SingleFlight::new();

/// At most one blocking read per keychain item. A read parked on a prompt
/// nobody answers does not come back, and a caller's timeout cannot cancel a
/// blocking thread; with a new thread per attempt the scheduled worker's
/// five-minute retries would drain tokio's blocking pool over a weekend. A
/// caller that finds a read already out waits on that one, so concurrent
/// callers (`sync.watch` for every account on reconnect) share one read, and
/// `keychain.retry` joins a read still waiting on the prompt the user can see.
pub(crate) struct SingleFlight<T> {
    /// The read out, whether it may prompt, and the write generation it
    /// started in.
    out: std::sync::Mutex<Option<(bool, u64, SharedRead<T>)>>,
    /// Bumped after every write this daemon makes to the item, and for the
    /// blob after every write the shell announces: a read that started
    /// before it may not have seen that write.
    generation: std::sync::atomic::AtomicU64,
}

impl<T: Clone + Send + Sync + 'static> SingleFlight<T> {
    pub(crate) const fn new() -> Self {
        Self {
            out: std::sync::Mutex::new(None),
            generation: std::sync::atomic::AtomicU64::new(0),
        }
    }

    /// The current write generation.
    pub(crate) fn generation(&self) -> u64 {
        self.generation.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// A write to the item landed: reads already out are stale for a caller
    /// that asks `read_since` the new generation. Answers it.
    pub(crate) fn bump(&self) -> u64 {
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }

    /// Join the read out for this item, or start one. A non-interactive caller
    /// joins whatever is out. An interactive one joins only an interactive
    /// read: behind a non-interactive one (which fails fast) it waits, then
    /// starts its own, so a retry the user asked for always gets its prompt.
    pub(crate) async fn read(
        &'static self,
        interactive: bool,
        read: impl FnOnce(bool) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        self.read_since(0, interactive, read).await
    }

    /// `read`, answered only by a read that started in generation `since` or
    /// later: one already out from before a write is waited out (never a
    /// second thread beside it), then a fresh one starts. What a writer and
    /// the app's own reads use, so neither works from a blob older than the
    /// last write the daemon made.
    pub(crate) async fn read_since(
        &'static self,
        since: u64,
        interactive: bool,
        read: impl FnOnce(bool) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let mut read = Some(read);
        loop {
            let (answers, shared) = {
                let mut out = self.out.lock().unwrap_or_else(|e| e.into_inner());
                match &*out {
                    Some((out_interactive, started, shared)) => {
                        #[cfg(test)]
                        test_blob_join(self as *const Self as usize);
                        (
                            (*out_interactive || !interactive) && *started >= since,
                            shared.clone(),
                        )
                    }
                    None => {
                        // Taken once: a caller that starts a read returns its result.
                        let read = read.take().expect("a read is started at most once");
                        let shared = unshared(move || {
                            let result = read(interactive);
                            // Released when the read really returns, never when
                            // a caller gives up on it. Waits for the caller to
                            // finish storing it below.
                            *self.out.lock().unwrap_or_else(|e| e.into_inner()) = None;
                            result
                        });
                        *out = Some((interactive, self.generation(), shared.clone()));
                        (true, shared)
                    }
                }
            };
            let result = shared.await;
            if answers {
                return result;
            }
        }
    }
}

fn unshared<T: Clone + Send + Sync + 'static>(
    read: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> SharedRead<T> {
    tokio::task::spawn_blocking(read)
        .map(|joined| joined.unwrap_or_else(|e| Err(format!("the keychain read panicked: {e}"))))
        .boxed()
        .shared()
}

// ── Keychain gate ───────────────────────────────────────────────────────────
//
// Per item: a read the user can fix by unlocking the keychain (locked, a
// refused or unanswered prompt) blocks that item; the next read of the same
// item that answers clears it. The gate is blocked while any item is, because
// a refusal is per item (the app's blob can prompt while the daemon's own AI
// key reads fine). Only blocked/clear flips are events, one `keychain-status`
// each, which the app turns into its unlock dialog. With no app listening,
// the daemon posts a banner itself so somebody learns sync and scheduled
// sends are paused.

/// How long a keychain read gets when the user asked for it (`keychain.retry`)
/// and may be typing a password into a macOS prompt.
const RETRY_TIMEOUT: Duration = Duration::from_secs(120);
/// At most one daemon-posted banner per this long, however often the gate flaps.
const BANNER_EVERY: Duration = Duration::from_secs(30 * 60);

struct Blocked {
    item: &'static str,
    reason: &'static str,
    since_ms: i64,
}

pub(crate) struct KeychainGate {
    /// Blocked items, earliest first.
    blocked: std::sync::Mutex<Vec<Blocked>>,
    /// Signalled on every newly blocked item, so the watcher sleeps while the
    /// gate is clear. `notify_one` keeps a permit, so a block that lands
    /// before the watcher waits is not missed.
    newly_blocked: tokio::sync::Notify,
    events: std::sync::OnceLock<EventBus>,
    last_banner: std::sync::Mutex<Option<std::time::Instant>>,
}

pub(crate) static GATE: KeychainGate = KeychainGate::new();

/// Called once from main, so the four credential callers keep their signatures.
pub fn install_events(bus: EventBus) {
    let _ = GATE.events.set(bus);
}

impl KeychainGate {
    const fn new() -> Self {
        Self {
            blocked: std::sync::Mutex::new(Vec::new()),
            newly_blocked: tokio::sync::Notify::const_new(),
            events: std::sync::OnceLock::new(),
            last_banner: std::sync::Mutex::new(None),
        }
    }

    /// The first reason an item blocked with sticks until that item clears.
    pub(crate) fn block(&self, item: &'static str, reason: &'static str) {
        self.block_with_status(item, reason, None);
    }

    /// `block`, with the OSStatus macOS answered, for the log line.
    fn block_with_status(&self, item: &'static str, reason: &'static str, os_status: Option<i32>) {
        {
            let mut blocked = self.blocked.lock().unwrap_or_else(|e| e.into_inner());
            if blocked.iter().any(|b| b.item == item) {
                return;
            }
            let since_ms = mailvault_core::clock::now_ms();
            blocked.push(Blocked {
                item,
                reason,
                since_ms,
            });
            self.newly_blocked.notify_one();
            if blocked.len() > 1 {
                return;
            }
        }
        let status = os_status
            .map(|c| format!(", OSStatus {c}"))
            .unwrap_or_default();
        warn!("[keychain] blocked ({item}: {reason}{status}); sync and scheduled sends wait for an unlock");
        let Some(bus) = self.events.get() else { return };
        if !bus.emit(
            "keychain-status",
            json!({"blocked": true, "reason": reason}),
        ) {
            self.banner();
        }
    }

    pub(crate) fn clear(&self, item: &'static str) {
        {
            let mut blocked = self.blocked.lock().unwrap_or_else(|e| e.into_inner());
            let before = blocked.len();
            blocked.retain(|b| b.item != item);
            if before == 0 || !blocked.is_empty() {
                return;
            }
        }
        info!("[keychain] readable again");
        if let Some(bus) = self.events.get() {
            bus.emit("keychain-status", json!({"blocked": false}));
        }
    }

    fn may_prompt(&self) -> bool {
        !self.is_blocked()
    }

    fn blocked_items(&self) -> Vec<&'static str> {
        self.blocked
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|b| b.item)
            .collect()
    }

    pub(crate) fn is_blocked(&self) -> bool {
        !self
            .blocked
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
    }

    pub(crate) fn status(&self) -> Value {
        match self
            .blocked
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .first()
        {
            Some(b) => json!({"blocked": true, "reason": b.reason, "since": b.since_ms}),
            None => json!({"blocked": false}),
        }
    }

    fn banner(&self) {
        {
            let mut last = self.last_banner.lock().unwrap_or_else(|e| e.into_inner());
            if last.is_some_and(|t| t.elapsed() < BANNER_EVERY) {
                return;
            }
            *last = Some(std::time::Instant::now());
        }
        // Its own thread: an Objective-C call that stalls must not park a
        // runtime worker or the blocking pool.
        std::thread::spawn(banner::post);
    }
}

/// `get_password` with the gate kept in step for `item`: a read that answers,
/// even with "nothing stored", clears it; one unlocking would fix blocks it.
/// `Ok(None)` is `NoEntry`. A non-interactive read of an item that needs a
/// prompt fails with errSecInteractionNotAllowed, which leaves an already
/// blocked item blocked with its first reason.
fn read_entry(
    entry: &Entry,
    item: &'static str,
    interactive: bool,
) -> keyring::Result<Option<String>> {
    match with_interaction(interactive, || entry.get_password()) {
        Ok(pw) => {
            GATE.clear(item);
            Ok(Some(pw))
        }
        Err(keyring::Error::NoEntry) => {
            GATE.clear(item);
            Ok(None)
        }
        Err(e) => {
            let code = os_status(&e);
            if interactive {
                // Quiet probes fail every 5 s while blocked; only a read that
                // could prompt is worth a line.
                warn!("[keychain] {item} read failed: {e} (OSStatus {code:?})");
            }
            if let Some(reason) = mailvault_core::keychain::keychain_block_reason(code, false) {
                GATE.block_with_status(item, reason, code);
            }
            Err(e)
        }
    }
}

/// `read` with macOS's keychain prompts allowed or not. The switch
/// (`SecKeychainSetUserInteractionAllowed`) is process-wide, so one lock spans
/// switch, read and restore: a probe never silences an interactive read, and an
/// interactive read never runs while a probe has prompts off. Single-flight
/// keeps it to one waiting thread per item while a prompt is up.
#[cfg(target_os = "macos")]
fn with_interaction<R>(interactive: bool, read: impl FnOnce() -> R) -> R {
    static SWITCH: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _held = SWITCH.lock().unwrap_or_else(|e| e.into_inner());
    // Restores prompts on drop, before the lock is released.
    let _quiet = (!interactive)
        .then(security_framework::os::macos::keychain::SecKeychain::disable_user_interaction);
    read()
}

#[cfg(not(target_os = "macos"))]
fn with_interaction<R>(_interactive: bool, read: impl FnOnce() -> R) -> R {
    read()
}

/// The `OSStatus` keyring boxed away, recoverable only before it is stringified.
#[cfg(target_os = "macos")]
fn os_status(e: &keyring::Error) -> Option<i32> {
    match e {
        keyring::Error::PlatformFailure(b) | keyring::Error::NoStorageAccess(b) => b
            .downcast_ref::<security_framework::base::Error>()
            .map(|e| e.code()),
        _ => None,
    }
}

#[cfg(not(target_os = "macos"))]
fn os_status(_: &keyring::Error) -> Option<i32> {
    None
}

// ── Watcher ─────────────────────────────────────────────────────────────────

/// How often a blocked item is read again while the user may be unlocking the
/// keychain some other way (Keychain Access, the app's own prompt).
const PROBE_EVERY: Duration = Duration::from_secs(5);

/// The daemon's own look at keychain access, so the gate does not depend on
/// something happening to ask for credentials: the blob is read once at
/// start, and blocked items are read again every `PROBE_EVERY` until they
/// answer. Every read goes through the single-flight guarded path, so a probe
/// joins a read still parked on a prompt instead of starting another thread.
/// `on_clear` runs when the gate empties (the scheduled worker's wake).
pub(crate) fn start_watcher(on_clear: impl Fn() + Send + 'static) {
    tokio::spawn(async move {
        // The read that discovers a problem: the one allowed to prompt.
        probe(CREDENTIALS_KEY, may_prompt()).await;
        watch(&GATE, probe, PROBE_EVERY, on_clear).await;
    });
}

async fn probe(item: &'static str, interactive: bool) {
    // The result does not matter here: the read settles its own item.
    let _ = match item {
        CREDENTIALS_KEY => guarded(item, blob_read(interactive), AI_KEY_TIMEOUT)
            .await
            .map(|_| ()),
        _ => guarded(item, ai_key_read(interactive), AI_KEY_TIMEOUT)
            .await
            .map(|_| ()),
    };
}

/// Sleeps while the gate is clear (no polling), and while it is blocked reads
/// every blocked item once per `every`, never interactively: the one prompt of
/// this episode is already up or already answered, and a probe that finds its
/// read still out joins it.
async fn watch<F, Fut>(gate: &KeychainGate, probe: F, every: Duration, on_clear: impl Fn())
where
    F: Fn(&'static str, bool) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    loop {
        let items = gate.blocked_items();
        if items.is_empty() {
            gate.newly_blocked.notified().await;
            continue;
        }
        tokio::time::sleep(every).await;
        for item in items {
            probe(item, false).await;
        }
        if !gate.is_blocked() {
            on_clear();
        }
    }
}

/// `keychain.retry`: both items the daemon reads, under a clock long enough
/// for the user to answer macOS's prompt. The one kind of read besides the
/// first that may raise that prompt, because the user asked. An interactive
/// read still out (parked on the prompt the user is looking at) is joined,
/// not started again; a quiet probe's read is waited out first. `ok`
/// once no item is blocked: each read settles its own item, and a failure
/// unlocking cannot fix (a corrupt blob, nothing stored) is not the gate's.
///
/// First it unlocks the default keychain itself, with macOS's unlock dialog:
/// after the user cancels a prompt, macOS does not prompt that process again
/// for the item reads, so without this an Unlock could never bring one back.
pub(crate) async fn retry() -> Value {
    let unlock = tokio::time::timeout(
        RETRY_TIMEOUT,
        UNLOCK.read(true, |_| unlock_default_keychain()),
    );
    let reads = async {
        let _ = tokio::join!(
            guarded(CREDENTIALS_KEY, blob_read(true), RETRY_TIMEOUT),
            guarded(AI_ENDPOINT_KEY_ENTRY, ai_key_read(true), RETRY_TIMEOUT),
        );
    };
    retry_with(
        &GATE,
        async { unlock.await.unwrap_or_else(|_| Err("timeout".to_string())) },
        reads,
    )
    .await
}

/// The unlock dialog, one at a time however often Unlock is pressed.
static UNLOCK: SingleFlight<()> = SingleFlight::new();

/// `retry` with the unlock and the reads passed in, so the order is testable
/// without a keychain. `unlock` answers `Err(reason)` when the user cancelled
/// or it failed; the reads never start then.
async fn retry_with(
    gate: &KeychainGate,
    unlock: impl std::future::Future<Output = Result<(), String>>,
    reads: impl std::future::Future<Output = ()>,
) -> Value {
    if let Err(reason) = unlock.await {
        return json!({"ok": false, "reason": reason});
    }
    reads.await;
    let status = gate.status();
    if status["blocked"] == true {
        warn!("[keychain] retry: still blocked ({})", status["reason"]);
        json!({"ok": false, "reason": status["reason"]})
    } else {
        json!({"ok": true})
    }
}

/// Unlocks the default (login) keychain with macOS's own dialog, only when it
/// is locked: `SecKeychainGetStatus` says so first, so an unlocked keychain
/// never shows a dialog. `Err` is the reason for the card ("denied" on a
/// cancel). Under the same lock as the reads, so a quiet probe cannot have
/// prompts switched off while the dialog is meant to show.
#[cfg(target_os = "macos")]
fn unlock_default_keychain() -> Result<(), String> {
    use std::ffi::c_void;
    #[link(name = "Security", kind = "framework")]
    extern "C" {
        // NULL keychain = the default keychain, for both.
        fn SecKeychainGetStatus(keychain: *const c_void, status: *mut u32) -> i32;
        fn SecKeychainUnlock(
            keychain: *const c_void,
            password_length: u32,
            password: *const c_void,
            use_password: u8,
        ) -> i32;
    }
    const UNLOCKED: u32 = 1; // kSecUnlockStateStatus

    with_interaction(true, || {
        let mut state = 0u32;
        // SAFETY: plain out-parameter call on the default keychain.
        let code = unsafe { SecKeychainGetStatus(std::ptr::null(), &mut state) };
        if code == 0 && state & UNLOCKED != 0 {
            return Ok(());
        }
        // SAFETY: usePassword false, so no password pointer is read; macOS
        // shows its own unlock dialog.
        let code = unsafe { SecKeychainUnlock(std::ptr::null(), 0, std::ptr::null(), 0) };
        if code == 0 {
            return Ok(());
        }
        let reason =
            mailvault_core::keychain::keychain_block_reason(Some(code), false).unwrap_or("error");
        warn!(
            "[keychain] retry: unlocking the default keychain failed ({reason}, OSStatus {code})"
        );
        Err(reason.to_string())
    })
}

#[cfg(not(target_os = "macos"))]
fn unlock_default_keychain() -> Result<(), String> {
    Ok(())
}

/// The daemon's own banner, for when the gate closes with no app open.
///
/// UNPROVEN: posting through UNUserNotificationCenter from the daemon relies on
/// `NSBundle.mainBundle` resolving to `MailVault.app` (the binary sits in its
/// `Contents/MacOS`), so the banner posts as MailVault and a click opens the
/// app, which asks `keychain.status` on start. Anything else (a bare binary in
/// dev or tests) only logs: UNUserNotificationCenter throws for a process
/// without a bundle, and under `panic = "abort"` that cannot be caught.
#[cfg(target_os = "macos")]
mod banner {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSBundle, NSError, NSLocale, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotificationRequest,
        UNUserNotificationCenter,
    };
    use tracing::warn;

    pub fn post() {
        objc2::rc::autoreleasepool(|_| {
            let bundle = NSBundle::mainBundle();
            if !bundle.bundlePath().to_string().ends_with(".app")
                || bundle.bundleIdentifier().is_none()
            {
                warn!("[keychain] not inside an app bundle; no banner posted");
                return;
            }
            let lang = NSLocale::preferredLanguages()
                .firstObject()
                .map(|l| l.to_string())
                .unwrap_or_default();
            let (title, body) = mailvault_core::keychain::keychain_banner_text(&lang);
            let content = UNMutableNotificationContent::new();
            content.setTitle(&NSString::from_str(title));
            content.setBody(&NSString::from_str(body));
            let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
                &NSString::from_str("mailvault-keychain-blocked"),
                &content,
                None,
            );
            let deliver = RcBlock::new(move |granted: Bool, _error: *mut NSError| {
                if granted.as_bool() {
                    UNUserNotificationCenter::currentNotificationCenter()
                        .addNotificationRequest_withCompletionHandler(&request, None);
                } else {
                    warn!("[keychain] notifications not authorized; banner dropped");
                }
            });
            UNUserNotificationCenter::currentNotificationCenter()
                .requestAuthorizationWithOptions_completionHandler(
                    UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
                    &deliver,
                );
        });
    }
}

#[cfg(not(target_os = "macos"))]
mod banner {
    pub fn post() {}
}

/// Guards every test (in this module or elsewhere in the crate, e.g.
/// `server.rs`'s RPC-level sync.now test) that sets a process-global test env
/// var this file reads (`MAILVAULT_TEST_CREDENTIALS`, `MAILVAULT_TEST_AI_KEY`
/// below). Cargo runs a crate's tests on parallel threads by default; two
/// tests setting the same var to two different values at once would race.
/// Take this lock for the env var's entire set-use-remove span.
#[cfg(test)]
pub(crate) fn test_env_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

// ── AI endpoint API key (Phase 3b) ──────────────────────────────────────────
//
// A dedicated keychain entry, distinct from `CREDENTIALS_KEY`'s per-account
// blob above: `ai.set_endpoint_key` writes here, `Provider::Endpoint`'s
// generate call reads it. Never mixed into app.db, settings JSON, or a log
// line — Ollama's OpenAI-compatible endpoint works fine with nothing stored
// here at all (`resolve_ai_endpoint_key` reads that case as `Ok(None)`, not
// an error).

const AI_ENDPOINT_KEY_ENTRY: &str = "ai_endpoint_api_key";
/// How long any keychain read or write gets before it is abandoned: long
/// enough for a slow unlock, short enough that a prompt nobody will answer
/// cannot hold a runtime worker for the rest of the session.
const AI_KEY_TIMEOUT: Duration = Duration::from_secs(20);

/// Same debug-only file bypass as `test_credentials_path` above, so tests
/// don't have to touch a real OS keychain.
#[cfg(debug_assertions)]
fn test_ai_key_path() -> Option<PathBuf> {
    std::env::var_os("MAILVAULT_TEST_AI_KEY").map(PathBuf::from)
}

#[cfg(not(debug_assertions))]
fn test_ai_key_path() -> Option<PathBuf> {
    None
}

fn store_ai_endpoint_key(key: &str) -> Result<(), String> {
    if let Some(store) = sealed() {
        return store.set_ai_key(Some(key.to_string()));
    }
    if let Some(path) = test_ai_key_path() {
        return std::fs::write(&path, key)
            .map_err(|e| format!("failed to write test ai key file: {e}"));
    }
    let entry = open_entry(AI_ENDPOINT_KEY_ENTRY)
        .map_err(|e| format!("failed to create keyring entry: {e}"))?;
    entry
        .set_password(key)
        .map_err(|e| format!("failed to write keychain: {e}"))
}

/// `Ok(None)` (not an error) means nothing has been stored yet — the normal
/// state for an endpoint (e.g. Ollama) that needs no key at all.
fn resolve_ai_endpoint_key(interactive: bool) -> Result<Option<String>, String> {
    let key = resolve_ai_endpoint_key_unaudited(interactive);
    audit_secret_read(AI_ENDPOINT_KEY_ENTRY, "an AI request", audit_found(&key));
    key
}

fn resolve_ai_endpoint_key_unaudited(interactive: bool) -> Result<Option<String>, String> {
    if let Some(store) = sealed() {
        return store.secrets().map(|s| s.ai_endpoint_key);
    }
    if let Some(path) = test_ai_key_path() {
        return match std::fs::read_to_string(&path) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("failed to read test ai key file: {e}")),
        };
    }
    let entry = open_entry(AI_ENDPOINT_KEY_ENTRY)
        .map_err(|e| format!("failed to create keyring entry: {e}"))?;
    read_entry(&entry, AI_ENDPOINT_KEY_ENTRY, interactive)
        .map_err(|e| format!("failed to read keychain: {e}"))
}

/// A keychain ACL can prompt the user and then block the reader until
/// somebody answers — an API key this binary was never approved for is
/// exactly that case. Never call `resolve_ai_endpoint_key`/
/// `store_ai_endpoint_key` inline in an async fn; go through these guarded
/// wrappers instead, which mirror `scheduled_send_worker::resolve_credentials`'s
/// spawn_blocking + timeout shape.
pub async fn resolve_ai_endpoint_key_guarded() -> Result<Option<String>, String> {
    guarded(
        AI_ENDPOINT_KEY_ENTRY,
        ai_key_read(may_prompt()),
        AI_KEY_TIMEOUT,
    )
    .await
}

pub async fn store_ai_endpoint_key_guarded(key: String) -> Result<(), String> {
    let write = tokio::task::spawn_blocking(move || store_ai_endpoint_key(&key));
    match tokio::time::timeout(AI_KEY_TIMEOUT, write).await {
        Ok(Ok(result)) => result,
        Ok(Err(e)) => Err(format!("the keychain write panicked: {e}")),
        Err(_) => Err(
            "the keychain did not answer in time (it may be locked or waiting on a prompt)"
                .to_string(),
        ),
    }
}

// ── OpenPGP and S/MIME secret keys ──────────────────────────────────────────
//
// Every imported key in one entry per kind: a JSON list of `mailvault_core::pgp::StoredKey`
// (armored key + passphrase, kept so decryption runs unattended), and one of
// `mailvault_core::smime::StoredIdentity` (key + certificates). A
// key outgrows Windows' secret limit on its own, so the entry is split the
// way the account blob is. Not in a portable copy's sealed store: a portable
// copy reads no such key, refuses an import, and the offload that empties
// the host keychain removes these entries too.

struct KeyList {
    entry: &'static str,
    /// Debug builds: the file that stands in for the keychain entry.
    test_env: &'static str,
    what: &'static str,
}

const PGP_KEYS: KeyList = KeyList { entry: "pgp_secret_keys", test_env: "MAILVAULT_TEST_PGP_KEYS", what: "OpenPGP" };
const SMIME_KEYS: KeyList = KeyList { entry: "smime_identities", test_env: "MAILVAULT_TEST_SMIME_KEYS", what: "S/MIME" };

impl KeyList {
    #[cfg(debug_assertions)]
    fn test_path(&self) -> Option<PathBuf> {
        std::env::var_os(self.test_env).map(PathBuf::from)
    }

    #[cfg(not(debug_assertions))]
    fn test_path(&self) -> Option<PathBuf> {
        let _ = self.test_env;
        None
    }
}

/// Nothing stored is an empty list; any other failure is an `Err`, never an
/// empty list, because an import rewrites the whole entry from what it read.
fn read_key_list<T: serde::de::DeserializeOwned>(list: &KeyList, interactive: bool) -> Result<Vec<T>, String> {
    let keys = read_key_list_unaudited(list, interactive);
    audit_secret_read(
        list.entry,
        list.what,
        keys.as_ref().ok().map(|keys: &Vec<T>| !keys.is_empty()),
    );
    keys
}

fn read_key_list_unaudited<T: serde::de::DeserializeOwned>(list: &KeyList, interactive: bool) -> Result<Vec<T>, String> {
    if sealed().is_some() {
        return Ok(Vec::new());
    }
    let json = match list.test_path() {
        Some(path) => match std::fs::read_to_string(&path) {
            Ok(json) => json,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(format!("failed to read test {} keys: {e}", list.what)),
        },
        None => {
            let entry = open_entry(list.entry)
                .map_err(|e| format!("failed to create keyring entry: {e}"))?;
            // A plain read, not `read_entry`: this item stays out of the gate.
            let primary = match with_interaction(interactive, || entry.get_password()) {
                Ok(primary) => primary,
                Err(keyring::Error::NoEntry) => return Ok(Vec::new()),
                Err(e) => return Err(format!("failed to read keychain: {e}")),
            };
            mailvault_core::keychain::join_secret(list.entry, &primary, &mut |name| {
                match open_entry(name).and_then(|e| e.get_password()) {
                    Ok(value) => Ok(Some(value)),
                    Err(keyring::Error::NoEntry) => Ok(None),
                    Err(e) => Err(e.to_string()),
                }
            })
            .map_err(|e| format!("failed to read keychain: {e}"))?
        }
    };
    serde_json::from_str(&json).map_err(|e| format!("failed to parse the {} keys: {e}", list.what))
}

/// Parts first, then the primary, then the previous generation's parts, the
/// order `store_credentials` keeps: a reader always finds a complete set.
fn write_key_list<T: serde::Serialize>(list: &KeyList, keys: &[T]) -> Result<(), String> {
    use mailvault_core::keychain::{secret_limit, split_secret, stale_parts};
    if sealed().is_some() {
        return Err(format!("{} keys cannot be imported into a portable copy", list.what));
    }
    let json = serde_json::to_string(keys).map_err(|e| e.to_string())?;
    if let Some(path) = list.test_path() {
        return std::fs::write(&path, json)
            .map_err(|e| format!("failed to write test {} keys: {e}", list.what));
    }
    let entry = |name: &str| {
        open_entry(name)
            .map_err(|e| format!("failed to create keyring entry: {e}"))
    };
    let primary = entry(list.entry)?;
    let old = primary.get_password().ok();
    audit_secret_read(list.entry, "replacing the keys", Some(old.is_some()));
    let generation = format!(
        "{:x}",
        mailvault_core::clock::now_ms_u64()
    );
    let split = split_secret(list.entry, &json, secret_limit(), &generation);
    for (name, value) in &split.parts {
        entry(name)?
            .set_password(value)
            .map_err(|e| format!("failed to write keychain: {e}"))?;
    }
    primary
        .set_password(&split.primary)
        .map_err(|e| format!("failed to write keychain: {e}"))?;
    for name in stale_parts(list.entry, old.as_deref(), &split) {
        if let Err(e) = entry(&name).and_then(|e| e.delete_credential().map_err(|e| e.to_string()))
        {
            warn!("[keys] could not remove stale keychain part {name}: {e}");
        }
    }
    Ok(())
}

fn read_pgp_keys(interactive: bool) -> Result<Vec<mailvault_core::pgp::StoredKey>, String> {
    read_key_list(&PGP_KEYS, interactive)
}

fn read_smime_identities(interactive: bool) -> Result<Vec<mailvault_core::smime::StoredIdentity>, String> {
    read_key_list(&SMIME_KEYS, interactive)
}

static PGP_KEYS_READ: SingleFlight<Vec<mailvault_core::pgp::StoredKey>> = SingleFlight::new();
static SMIME_IDENTITIES_READ: SingleFlight<Vec<mailvault_core::smime::StoredIdentity>> = SingleFlight::new();

const KEYCHAIN_SILENT: &str = "the keychain did not answer in time (it may be locked or waiting on a prompt)";

/// A read of one key list, off the async workers and under a clock, and
/// never prompting. Outside the keychain gate on purpose: decryption is best
/// effort, and neither the watcher nor `keychain.retry` re-reads this item,
/// so a block here would hold sync and scheduled sends with nothing to clear it.
async fn key_list_guarded<T: Clone + Send + Sync + 'static>(
    list: &KeyList,
    flight: &'static SingleFlight<Vec<T>>,
    read: fn(bool) -> Result<Vec<T>, String>,
) -> Result<Vec<T>, String> {
    let read: BoxFuture<'static, Result<Vec<T>, String>> = if list.test_path().is_some() {
        unshared(move || read(false)).boxed()
    } else {
        flight.read(false, read).boxed()
    };
    tokio::time::timeout(AI_KEY_TIMEOUT, read).await.unwrap_or_else(|_| Err(KEYCHAIN_SILENT.to_string()))
}

/// The imported OpenPGP keys.
pub async fn resolve_pgp_keys_guarded() -> Result<Vec<mailvault_core::pgp::StoredKey>, String> {
    key_list_guarded(&PGP_KEYS, &PGP_KEYS_READ, read_pgp_keys).await
}

/// The imported S/MIME certificates with their private keys.
pub async fn resolve_smime_identities_guarded() -> Result<Vec<mailvault_core::smime::StoredIdentity>, String> {
    key_list_guarded(&SMIME_KEYS, &SMIME_IDENTITIES_READ, read_smime_identities).await
}

/// Change and write back a key list just read.
async fn save_key_list<T: Clone + serde::Serialize + Send + 'static>(
    list: &'static KeyList,
    mut keys: Vec<T>,
    change: impl FnOnce(&mut Vec<T>) -> Result<(), String>,
) -> Result<Vec<T>, String> {
    change(&mut keys)?;
    let to_write = keys.clone();
    let write = tokio::task::spawn_blocking(move || write_key_list(list, &to_write));
    match tokio::time::timeout(AI_KEY_TIMEOUT, write).await {
        Ok(Ok(result)) => result?,
        Ok(Err(e)) => return Err(format!("the keychain write panicked: {e}")),
        Err(_) => return Err(KEYCHAIN_SILENT.to_string()),
    }
    Ok(keys)
}

/// One change at a time, so two imports never lose one key.
static KEY_LIST_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Read, change and write back the key list. A failed read fails the change:
/// starting from an empty list would drop every key already imported.
pub async fn update_pgp_keys(
    change: impl FnOnce(&mut Vec<mailvault_core::pgp::StoredKey>) -> Result<(), String>,
) -> Result<Vec<mailvault_core::pgp::StoredKey>, String> {
    let _held = KEY_LIST_WRITE.lock().await;
    save_key_list(&PGP_KEYS, resolve_pgp_keys_guarded().await?, change).await
}

/// [`update_pgp_keys`] for the S/MIME certificates.
pub async fn update_smime_identities(
    change: impl FnOnce(&mut Vec<mailvault_core::smime::StoredIdentity>) -> Result<(), String>,
) -> Result<Vec<mailvault_core::smime::StoredIdentity>, String> {
    let _held = KEY_LIST_WRITE.lock().await;
    save_key_list(&SMIME_KEYS, resolve_smime_identities_guarded().await?, change).await
}

// ── The app's credentials, read and written here (Phase 1, step 0b) ────────
//
// Native preparation: the existing app adapters still use the shell path.
// `credentials.get` explicitly returns the blob with the existing status, and
// `credentials.save` / `.update` / `.delete` change it one account at a
// time. Each change reads the blob fresh (never a read that started before
// the last write), applies only the ids it names, and writes the whole blob
// back in the store's own order, one change at a time. A read that did not
// succeed fails the change: starting from an empty blob would drop every
// other account's secrets. Only "nothing stored yet" starts from empty.
//
// Same backends and precedence as the app's commands: a portable copy's
// sealed store, then the debug file bypass, then the keychain (service
// `com.mailvault.app`, entry `credentials`, split into parts on Windows).
// On the keychain the primary item is updated in place, never deleted and
// recreated, so on macOS it keeps the access list it was created with.
//
// Mutation replies, events and logs carry only ids, counts and catalog keys.
// The explicit credentials.get read intentionally returns stored records.

/// Why a change was refused or failed; the RPC answers the catalog key.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum CredError {
    /// The blob could not be read (locked, refused, no answer, unparseable,
    /// a locked portable store): nothing was written.
    Unavailable,
    /// The write failed or outlived its reply clock. A timed-out blocking
    /// write may still complete; this does not prove storage is unchanged.
    WriteFailed,
    /// A write is parked (a keychain prompt nobody answered) or the one
    /// ahead took too long: nothing was written, try again later.
    Busy,
    /// The request is not a set of records the app writes.
    Invalid,
    /// An update for another grant than the one stored (a newer sign-in was
    /// saved since): nothing was written. An answer, not an error.
    StaleGrant,
}

impl CredError {
    pub(crate) fn catalog_key(&self) -> &'static str {
        match self {
            CredError::Unavailable => "errors.keychainUnavailable",
            CredError::WriteFailed => "errors.keychainWriteFailed",
            CredError::Busy => "errors.keychainBusy",
            CredError::Invalid | CredError::StaleGrant => "errors.credentialsInvalid",
        }
    }
}

/// One change the app asks for.
#[derive(Clone)]
pub(crate) enum CredChange {
    /// Each record replaces the one stored under its id (or is added). A
    /// record is the JSON text of an account object, stored as given.
    Save(HashMap<String, String>),
    /// `Save` for the ids the blob does not hold yet only: what the account
    /// list still carried from an older release, kept before it is scrubbed.
    SaveIfAbsent(HashMap<String, String>),
    /// These top-level fields merged into the stored record of `id`; nothing
    /// when there is no such record. With `chain` (the grant fingerprints of
    /// a refreshed pair, `oauth_tokens`), only over a stored record of that
    /// grant (else `StaleGrant`), and a refresh token only when it is a new
    /// one of the same grant.
    Update {
        id: String,
        fields: serde_json::Map<String, Value>,
        chain: Option<Vec<String>>,
    },
    /// A validated native snapshot; never deserialized from a public request.
    Refreshed(crate::oauth_tokens::PersistablePair),
    Delete(Vec<String>),
}

fn valid_records(records: &HashMap<String, String>) -> Result<(), CredError> {
    for (id, record) in records {
        let parsed = serde_json::from_str::<Value>(record).map_err(|_| CredError::Invalid)?;
        if id.is_empty() || !parsed.is_object() {
            return Err(CredError::Invalid);
        }
    }
    Ok(())
}

/// The ids `change` changes in `blob`, applied.
pub(crate) fn apply_change(
    blob: &mut HashMap<String, String>,
    change: &CredChange,
) -> Result<Vec<String>, CredError> {
    let mut changed = Vec::new();
    match change {
        CredChange::Refreshed(pair) => {
            let Some(raw) = blob.get(&pair.account_id) else {
                return Ok(changed);
            };
            let record: Value = serde_json::from_str(raw).map_err(|_| CredError::Unavailable)?;
            if !record.is_object() {
                return Err(CredError::Unavailable);
            }
            if !pair.matches_record(&record) {
                return Err(CredError::StaleGrant);
            }
            return apply_change(blob, &pair.change());
        }
        CredChange::Save(records) | CredChange::SaveIfAbsent(records) => {
            valid_records(records)?;
            let only_new = matches!(change, CredChange::SaveIfAbsent(_));
            let mut ids: Vec<&String> = records.keys().collect();
            ids.sort();
            for id in ids {
                let record = &records[id];
                if only_new && blob.contains_key(id) {
                    continue;
                }
                if blob.get(id) != Some(record) {
                    blob.insert(id.clone(), record.clone());
                    changed.push(id.clone());
                }
            }
        }
        CredChange::Update { id, fields, chain } => {
            let Some(raw) = blob.get(id) else {
                return Ok(changed);
            };
            let Ok(Value::Object(mut record)) = serde_json::from_str::<Value>(raw) else {
                return Err(CredError::Unavailable);
            };
            let mut fields = fields.clone();
            if let Some(chain) = chain {
                let stored = Value::Object(record.clone());
                // The grant stored now must be the pair's own.
                if !crate::oauth_tokens::record_fingerprint(&stored, None)
                    .is_some_and(|fp| chain.contains(&fp))
                {
                    return Err(CredError::StaleGrant);
                }
                // Both the retained app writer and native worker reach this
                // fresh-blob guard. Partial/non-pair updates retain their API.
                if fields
                    .get("oauth2AccessToken")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                {
                    if let Some(proposed) = fields.get("oauth2ExpiresAt").and_then(Value::as_f64) {
                        if record
                            .get("oauth2ExpiresAt")
                            .and_then(Value::as_f64)
                            .is_some_and(|stored| stored > proposed)
                        {
                            return Ok(changed);
                        }
                    }
                }
                let sent = fields
                    .get("oauth2RefreshToken")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                if let Some(rt) = sent {
                    let same = record.get("oauth2RefreshToken").and_then(Value::as_str)
                        == Some(rt.as_str());
                    let of_chain = crate::oauth_tokens::record_fingerprint(&stored, Some(&rt))
                        .is_some_and(|fp| chain.contains(&fp));
                    if same || !of_chain {
                        fields.remove("oauth2RefreshToken");
                    }
                }
            }
            let before = record.clone();
            for (k, v) in fields {
                record.insert(k, v);
            }
            if record != before {
                blob.insert(id.clone(), Value::Object(record).to_string());
                changed.push(id.clone());
            }
        }
        CredChange::Delete(ids) => {
            for id in ids {
                if blob.remove(id).is_some() && !changed.contains(id) {
                    changed.push(id.clone());
                }
            }
        }
    }
    Ok(changed)
}

/// What the app's `get_credentials` answered, from the daemon's read:
/// `{status, credentials}` (`granted`, `empty`) or `{status, message}`
/// (`denied`, `timed_out`, `unavailable`). The message is a code or a fixed
/// sentence, never the store's own error text (a parse error quotes values).
pub(crate) async fn app_read() -> Value {
    let since = BLOB_READ.generation();
    match guarded(
        CREDENTIALS_KEY,
        raw_read(may_prompt(), since),
        AI_KEY_TIMEOUT,
    )
    .await
    {
        Ok(Some(blob)) if !blob.is_empty() => json!({"status": "granted", "credentials": blob}),
        Ok(_) => json!({"status": "empty", "credentials": {}}),
        Err(e) => {
            let (status, message) = read_failure(&e);
            json!({"status": status, "message": message})
        }
    }
}

/// The status and message for a failed read.
fn read_failure(error: &str) -> (&'static str, String) {
    if error == E_PORTABLE_LOCKED {
        return ("unavailable", E_PORTABLE_LOCKED.to_string());
    }
    if error.contains("did not answer in time") {
        return (
            "timed_out",
            "The keychain did not answer in time".to_string(),
        );
    }
    let denied = GATE.status()["reason"] == "denied";
    let fallback = if denied {
        "Keychain access was refused"
    } else {
        "The keychain could not be read"
    };
    let message =
        mailvault_core::keychain::snap_keyring_hint(std::env::var_os("SNAP").is_some(), error)
            .map(str::to_owned)
            .unwrap_or_else(|| fallback.to_string());
    (if denied { "denied" } else { "unavailable" }, message)
}

/// One change at a time, across every backend: read, apply, write.
static APP_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// A write that outlived its clock still holds `APP_WRITE` until it returns
/// (so nothing it then lands can overwrite a newer change); every change
/// asked for meanwhile is answered `Busy` at once instead of queueing.
pub(crate) static WRITE_PARKED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
/// How long a change waits for the one ahead of it.
const APP_LOCK_WAIT: Duration = Duration::from_secs(5);

#[cfg(test)]
pub(crate) static TEST_WRITE_TIMEOUT_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);
/// Test seam: the next debug-file write parks until this is sent to.
#[cfg(test)]
pub(crate) static TEST_WRITE_GATE: std::sync::Mutex<Option<std::sync::mpsc::Receiver<()>>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
pub(crate) static TEST_WRITE_ENTERED: std::sync::Mutex<Option<std::sync::mpsc::Sender<()>>> =
    std::sync::Mutex::new(None);
#[cfg(test)]
pub(crate) static TEST_WRITE_FINISHED: std::sync::Mutex<Option<std::sync::mpsc::Sender<()>>> =
    std::sync::Mutex::new(None);

fn write_timeout() -> Duration {
    #[cfg(test)]
    {
        let ms = TEST_WRITE_TIMEOUT_MS.load(std::sync::atomic::Ordering::SeqCst);
        if ms > 0 {
            return Duration::from_millis(ms);
        }
    }
    AI_KEY_TIMEOUT
}

fn remaining_wait(ceiling: Duration, deadline: Option<tokio::time::Instant>) -> Duration {
    deadline.map(|end| ceiling.min(end.saturating_duration_since(tokio::time::Instant::now())))
        .unwrap_or(ceiling)
}

/// The write generation now (the `version` the credentials RPCs answer).
pub(crate) fn write_generation() -> u64 {
    BLOB_READ.generation()
}

type Job = Box<dyn FnOnce() -> Result<AppliedCredentials, MutationFailure> + Send>;

// Independent backend drain: cancellation tests must not wait for a finalizer
// that the baseline caller could drop. This never changes backend behavior.
#[cfg(test)]
static TEST_BACKEND_FINISHED: std::sync::Mutex<Option<std::sync::mpsc::Sender<()>>> =
    std::sync::Mutex::new(None);

/// Finalizes the actual backend outcome while APP_WRITE still excludes the
/// next writer. A late completion has exactly the same state effects; its
/// already-timed-out RPC remains an error.
fn finish_credential_change(
    state: &Arc<DaemonState>,
    result: Result<AppliedCredentials, MutationFailure>,
) -> Result<CredentialCompletion, MutationFailure> {
    match result {
        Ok(applied) => {
            let version = if applied.ids.is_empty() {
                BLOB_READ.generation()
            } else {
                let version = BLOB_READ.bump();
                info!(
                    "[keychain] credentials changed for {} account(s)",
                    applied.ids.len()
                );
                crate::handlers::oauth2::credentials_written(state);
                state.events.emit(
                    crate::handlers::credentials::CHANGED_EVENT,
                    json!({"ids":applied.ids,"version":version}),
                );
                version
            };
            Ok(CredentialCompletion { applied, version })
        }
        Err(MutationFailure::Credential(CredError::WriteFailed)) => {
            BLOB_READ.bump();
            state.tokens.credentials_changed();
            Err(CredError::WriteFailed.into())
        }
        Err(e) => Err(e),
    }
}

pub(crate) struct BlobSnapshot {
    pub records: HashMap<String, String>,
    pub generation: u64,
}
pub(crate) async fn read_account_save_snapshot() -> Result<BlobSnapshot, CredError> {
    let generation = BLOB_READ.generation();
    let records = guarded(
        CREDENTIALS_KEY,
        raw_read(may_prompt(), generation),
        AI_KEY_TIMEOUT,
    )
    .await
    .map_err(|_| CredError::Unavailable)?
    .unwrap_or_default();
    Ok(BlobSnapshot {
        records,
        generation,
    })
}

/// Optional local-delete proof: never ask the OS to display a credential
/// prompt while a short whole-store admission exclusion is held.
pub(crate) async fn read_account_removal_snapshot_quiet(
    deadline: tokio::time::Instant,
) -> Result<BlobSnapshot, CredError> {
    let generation = BLOB_READ.generation();
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining.is_zero() { return Err(CredError::Unavailable); }
    let records = guarded(CREDENTIALS_KEY, raw_read(false, generation),
        std::cmp::min(remaining, AI_KEY_TIMEOUT))
        .await.map_err(|_| CredError::Unavailable)?.unwrap_or_default();
    Ok(BlobSnapshot { records, generation })
}

/// Keep the credential writer excluded while an account-save caller proves a
/// pre-effect alternate reply against the current blob and document.
pub(crate) async fn read_account_save_serialized(
    deadline: tokio::time::Instant,
) -> Result<(BlobSnapshot, tokio::sync::MutexGuard<'static, ()>), CredError> {
    use std::sync::atomic::Ordering::SeqCst;
    if WRITE_PARKED.load(SeqCst) {
        return Err(CredError::Busy);
    }
    let held = tokio::time::timeout_at(
        deadline,
        tokio::time::timeout(APP_LOCK_WAIT, APP_WRITE.lock()),
    )
    .await
    .map_err(|_| CredError::Busy)?
    .map_err(|_| CredError::Busy)?;
    if WRITE_PARKED.load(SeqCst) {
        return Err(CredError::Busy);
    }
    let snapshot = tokio::time::timeout_at(deadline, read_account_save_snapshot())
        .await
        .map_err(|_| CredError::Busy)??;
    if WRITE_PARKED.load(SeqCst) || tokio::time::Instant::now() >= deadline {
        return Err(CredError::Busy);
    }
    Ok((snapshot, held))
}

/// Applies `change` to the stored blob. `Ok((ids, version))`: the ids it
/// changed (none: nothing was written) and the write generation after it.
/// At most `APP_LOCK_WAIT` + the read's clock + `write_timeout()` long.
pub(crate) async fn change_credentials(
    state: &Arc<DaemonState>,
    change: CredChange,
) -> Result<(Vec<String>, u64), CredError> {
    owned_change(
        state,
        CredentialOp::Change(change),
        None,
        None,
        Interaction::Interactive,
        None,
        None,
    )
    .await
    .map(|c| (c.applied.ids, c.version))
    .map_err(MutationFailure::credential)
}

#[derive(Clone, Copy)]
enum Interaction {
    Interactive,
    Quiet,
}

pub(crate) async fn change_credentials_admitted(
    state: &Arc<DaemonState>,
    change: CredChange,
    lease: AccountLease,
) -> Result<(Vec<String>, u64), CredError> {
    owned_change(
        state,
        CredentialOp::Change(change),
        Some(lease),
        None,
        Interaction::Interactive,
        None,
        None,
    )
    .await
    .map(|c| (c.applied.ids, c.version))
    .map_err(MutationFailure::credential)
}

pub(crate) async fn save_account_credentials(
    state: &Arc<DaemonState>,
    input: AccountSaveInput,
    persistence: PersistenceOwner,
) -> Result<CredentialCompletion, MutationFailure> {
    owned_change(
        state,
        CredentialOp::AccountSave(input),
        Some(persistence.lease.clone()),
        Some(persistence),
        Interaction::Interactive,
        None,
        None,
    )
    .await
}

pub(crate) async fn change_credentials_admitted_owned(
    state: &Arc<DaemonState>,
    change: CredChange,
    persistence: PersistenceOwner,
) -> Result<(Vec<String>, u64), CredError> {
    owned_change(
        state,
        CredentialOp::Change(change),
        Some(persistence.lease.clone()),
        Some(persistence),
        Interaction::Interactive,
        None,
        None,
    )
    .await
    .map(|c| (c.applied.ids, c.version))
    .map_err(MutationFailure::credential)
}

/// Removal waits for the real backend finalizer after a writer timeout, so
/// its Closing claim cannot be released while that child still mutates.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RemovalCredError { Failed, Unknown }

pub(crate) async fn change_credentials_admitted_owned_wait_actual(
    state: &Arc<DaemonState>,
    change: CredChange,
    persistence: PersistenceOwner,
    claim: Arc<RemovalClaim>,
    deadline: tokio::time::Instant,
) -> Result<(Vec<String>, u64), RemovalCredError> {
    let state = Arc::clone(state);
    let timed_out = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let timeout_flag = Arc::clone(&timed_out);
    let result = tokio::spawn(async move {
        let _claim = claim;
        owned_change(
            &state,
            CredentialOp::Change(change),
            Some(persistence.lease.clone()),
            Some(persistence),
            Interaction::Interactive,
            Some(timeout_flag),
            Some(deadline),
        )
        .await
        .map(|c| (c.applied.ids, c.version))
        .map_err(MutationFailure::credential)
    })
    .await;
    match result {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(_)) if timed_out.load(std::sync::atomic::Ordering::SeqCst) => Err(RemovalCredError::Unknown),
        Ok(Err(_)) => Err(RemovalCredError::Failed),
        Err(_) => Err(RemovalCredError::Unknown),
    }
}

#[cfg(test)]
pub(crate) static TEST_OWNED_COMPLETIONS: crate::test_gates::Gates<PathBuf, std::sync::mpsc::Sender<()>> = crate::test_gates::Gates::new();

// Dropping any RPC/worker awaiter cannot cancel the actual mutation owner.
async fn owned_change(
    state: &Arc<DaemonState>,
    op: CredentialOp,
    supplied: Option<AccountLease>,
    preowner: Option<PersistenceOwner>,
    mode: Interaction,
    wait_actual: Option<Arc<std::sync::atomic::AtomicBool>>,
    deadline_override: Option<tokio::time::Instant>,
) -> Result<CredentialCompletion, MutationFailure> {
    if !state.account_lifecycle.is_ready() {
        crate::account_lifecycle::start_bootstrap(Arc::clone(state));
    }
    if supplied.is_none() && state.account_admission.known_conflict(&op.ids()) {
        return Err(CredError::Busy.into());
    }
    let state = Arc::clone(state);
    tokio::spawn(async move {
        #[cfg(test)]
        let _done = TEST_OWNED_COMPLETIONS.take(&state.app_dir)
            .map(TestTaskDone);
        change_credentials_mode(&state, op, supplied, preowner, mode, wait_actual, deadline_override).await
    })
    .await
    .map_err(|_| MutationFailure::Credential(CredError::WriteFailed))?
}
async fn change_credentials_mode(
    state: &Arc<DaemonState>,
    op: CredentialOp,
    supplied: Option<AccountLease>,
    preowner: Option<PersistenceOwner>,
    mode: Interaction,
    wait_actual: Option<Arc<std::sync::atomic::AtomicBool>>,
    deadline_override: Option<tokio::time::Instant>,
) -> Result<CredentialCompletion, MutationFailure> {
    use std::sync::atomic::Ordering::SeqCst;
    let deadline = match (op.deadline(), deadline_override) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    };
    check_deadline(deadline)?;
    let interactive = matches!(mode, Interaction::Interactive);
    if WRITE_PARKED.load(SeqCst) {
        return Err(CredError::Busy.into());
    }
    let held = if interactive {
        tokio::time::timeout(remaining_wait(APP_LOCK_WAIT, deadline), APP_WRITE.lock())
            .await
            .map_err(|_| CredError::Busy)?
    } else {
        APP_WRITE.try_lock().map_err(|_| CredError::Busy)?
    };
    if WRITE_PARKED.load(SeqCst) {
        return Err(CredError::Busy.into());
    }
    check_deadline(deadline)?;
    let writer_generation = write_generation();
    let owner: LeaseOwner = Arc::new(std::sync::Mutex::new(preowner.clone()));
    let apply_state = Arc::clone(state);
    let apply_owner = Arc::clone(&owner);
    let apply_preowner = preowner.clone();
    let apply = move |blob: &mut HashMap<String, String>| {
        crate::account_workflows::apply_operation(
            blob,
            &op,
            &apply_state,
            supplied.as_ref(),
            apply_preowner.as_ref(),
            &apply_owner,
            writer_generation,
        )
    };
    let debug_path = test_credentials_path();
    #[cfg(test)]
    let debug_path = debug_path.filter(|_| test_keychain_backend().is_none());
    let job: Job = if let Some(store) = sealed() {
        Box::new(move || store.change_operation(apply, deadline))
    } else if let Some(path) = debug_path {
        Box::new(move || change_test_file(&path, apply, deadline))
    } else {
        if GATE.is_blocked() {
            return Err(CredError::Unavailable.into());
        }
        check_deadline(deadline)?;
        let since = BLOB_READ.generation();
        let mut blob = guarded(
            CREDENTIALS_KEY,
            raw_read(interactive, since),
            remaining_wait(AI_KEY_TIMEOUT, deadline),
        )
        .await
        .map_err(|_| CredError::Unavailable)?
        .unwrap_or_default();
        let applied = apply(&mut blob)?;
        drop(apply);
        if applied.ids.is_empty() {
            let result = finish_credential_change(state, Ok(applied));
            drop(held);
            drop(owner);
            return result;
        }
        let json = serde_json::to_string(&blob).map_err(|_| CredError::WriteFailed)?;
        #[cfg(test)]
        let synthetic = test_keychain_backend();
        Box::new(move || {
            check_deadline(deadline)?;
            with_interaction(interactive, || {
                #[cfg(test)]
                test_pause_keychain_entry();
                // The macOS interaction mutex can wait beyond this save's
                // deadline. The storage write starts only after this check.
                check_deadline(deadline)?;
                let write = || {
                    #[cfg(test)]
                    if let Some(backend) = synthetic {
                        return backend.write(&json, interactive);
                    }
                    write_keychain_blob(&json)
                };
                write()
                    .map(|()| applied)
                    .map_err(|_| MutationFailure::Credential(CredError::WriteFailed))
            })
        })
    };
    let mut task = tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        let _done = TEST_BACKEND_FINISHED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .map(TestTaskDone);
        job()
    });
    match tokio::time::timeout(remaining_wait(write_timeout(), deadline), &mut task).await {
        Ok(result) => {
            let result = finish_credential_change(
                state,
                result.unwrap_or(Err(CredError::WriteFailed.into())),
            );
            drop(held);
            drop(owner);
            #[cfg(test)]
            test_write_finished();
            result
        }
        Err(_) => {
            warn!("[keychain] the credentials write did not finish in time; changes wait until it returns");
            WRITE_PARKED.store(true, SeqCst);
            if let Some(flag) = wait_actual {
                flag.store(true, SeqCst);
                let result = task.await.unwrap_or(Err(CredError::WriteFailed.into()));
                let _ = finish_credential_change(state, result);
                WRITE_PARKED.store(false, SeqCst);
                drop(held);
                drop(owner);
                #[cfg(test)]
                test_write_finished();
                return Err(CredError::WriteFailed.into());
            }
            let state = Arc::clone(state);
            tokio::spawn(async move {
                let result = task.await.unwrap_or(Err(CredError::WriteFailed.into()));
                let _ = finish_credential_change(&state, result);
                WRITE_PARKED.store(false, SeqCst);
                drop(held);
                drop(owner);
                #[cfg(test)]
                test_write_finished();
            });
            Err(CredError::WriteFailed.into())
        }
    }
}

/// Same serializer, backends, clocks and finalizer; quiet admission never queues.
pub(crate) async fn change_credentials_quiet(
    state: &Arc<DaemonState>,
    change: CredChange,
) -> Result<(Vec<String>, u64), CredError> {
    owned_change(
        state,
        CredentialOp::Change(change),
        None,
        None,
        Interaction::Quiet,
        None,
        None,
    )
    .await
    .map(|c| (c.applied.ids, c.version))
    .map_err(MutationFailure::credential)
}

/// The debug file bypass: the same compact `{id: record}` JSON the app's
/// `store_credentials` writes there, replaced atomically.
fn change_test_file(
    path: &std::path::Path,
    apply: impl FnOnce(&mut HashMap<String, String>) -> Result<AppliedCredentials, MutationFailure>,
    deadline: Option<tokio::time::Instant>,
) -> Result<AppliedCredentials, MutationFailure> {
    check_deadline(deadline)?;
    let mut blob: HashMap<String, String> = match std::fs::read_to_string(path) {
        Ok(json) => serde_json::from_str(&json).map_err(|_| CredError::Unavailable)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
        Err(_) => return Err(CredError::Unavailable.into()),
    };
    let applied = apply(&mut blob)?;
    if applied.ids.is_empty() {
        return Ok(applied);
    }
    let json = serde_json::to_string(&blob).map_err(|_| CredError::WriteFailed)?;
    check_deadline(deadline)?;
    #[cfg(test)]
    test_pause_write();
    check_deadline(deadline)?;
    mailvault_core::fsx::write_atomic(path, json.as_bytes()).map_err(|_| CredError::WriteFailed)?;
    Ok(applied)
}

#[cfg(test)]
fn test_pause_write() {
    let gate = TEST_WRITE_GATE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if let Some(gate) = gate {
        if let Some(entered) = TEST_WRITE_ENTERED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = entered.send(());
        }
        let _ = gate.recv();
    }
}

#[cfg(test)]
fn test_write_finished() {
    if let Some(done) = TEST_WRITE_FINISHED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
    {
        let _ = done.send(());
    }
}

/// The blob into the keychain, parts first (Windows), in the order the
/// app's `store_credentials` keeps (`mailvault_core::keychain`).
fn write_keychain_blob(json: &str) -> Result<(), String> {
    use mailvault_core::keychain::{
        secret_limit, write_split_secret, SecretStore, SplitWriteError,
    };
    struct Keyring;
    impl SecretStore for Keyring {
        fn get(&mut self, name: &str) -> Result<Option<String>, String> {
            let read = match open_entry(name).and_then(|e| e.get_password()) {
                Ok(v) => Ok(Some(v)),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(e) => Err(e.to_string()),
            };
            audit_secret_read(name, "replacing the account store", audit_found(&read));
            read
        }
        fn set(&mut self, name: &str, value: &str) -> Result<(), String> {
            open_entry(name)
                .and_then(|e| e.set_password(value))
                .map_err(|e| e.to_string())
        }
        fn delete(&mut self, name: &str) -> Result<(), String> {
            open_entry(name)
                .and_then(|e| e.delete_credential())
                .map_err(|e| e.to_string())
        }
    }
    let generation = format!(
        "{:x}",
        mailvault_core::clock::now_ms_u64()
    );
    let written = write_split_secret(
        &mut Keyring,
        CREDENTIALS_KEY,
        json,
        secret_limit(),
        &generation,
    )
    .map_err(|e| match e {
        SplitWriteError::Part(e) => format!("a part could not be written: {e}"),
        SplitWriteError::Primary(e) => format!("the entry could not be written: {e}"),
    })?;
    for (name, e) in written.stale_left {
        warn!("[keychain] could not remove stale credentials part {name}: {e}");
    }
    Ok(())
}

impl SealedStore {
    /// `apply` on the open store's account blob, sealed to the drive when it
    /// changed something. Locked refuses (the caller would start from the
    /// empty set it sees while locked).
    pub(crate) fn change_credentials(
        &self,
        apply: impl FnOnce(&mut HashMap<String, String>) -> Result<Vec<String>, CredError>,
    ) -> Result<Vec<String>, CredError> {
        self.change_operation(
            |b| {
                apply(b)
                    .map(|ids| AppliedCredentials {
                        ids,
                        prepared: None,
                    })
                    .map_err(MutationFailure::Credential)
            },
            None,
        )
        .map(|a| a.ids)
        .map_err(MutationFailure::credential)
    }
    fn change_operation(
        &self,
        apply: impl FnOnce(&mut HashMap<String, String>) -> Result<AppliedCredentials, MutationFailure>,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<AppliedCredentials, MutationFailure> {
        check_deadline(deadline)?;
        let mut guard = self.opened();
        let Some((passphrase, current)) = guard.as_mut() else {
            return Err(CredError::Unavailable.into());
        };
        check_deadline(deadline)?;
        let mut next = current.clone();
        let applied = apply(&mut next.credentials)?;
        if applied.ids.is_empty() {
            return Ok(applied);
        }
        check_deadline(deadline)?;
        #[cfg(test)]
        if sealed().is_some_and(|store| std::ptr::eq(store, self)) {
            test_pause_write();
        }
        mailvault_core::portable::write_sealed(&self.path, passphrase, &next, self.params)
            .map_err(|_| CredError::WriteFailed)?;
        *current = next;
        Ok(applied)
    }
}

// The runtime keeps a second worker available so Drop can release and join
// a synthetic blocking job even while an assertion unwinds this test.
#[cfg(test)]
pub(crate) struct TestWritePause {
    release: Option<std::sync::mpsc::Sender<()>>,
    entered: std::sync::mpsc::Receiver<()>,
    done: Option<std::sync::mpsc::Receiver<()>>,
}

#[cfg(test)]
impl TestWritePause {
    pub(crate) fn arm() -> Self {
        Self::arm_with_timeout(300)
    }

    pub(crate) fn arm_with_timeout(timeout_ms: u64) -> Self {
        use crate::credentials::{
            TEST_WRITE_ENTERED, TEST_WRITE_FINISHED, TEST_WRITE_GATE, TEST_WRITE_TIMEOUT_MS,
        };
        let (release, gate) = std::sync::mpsc::channel();
        let (started, entered) = std::sync::mpsc::channel();
        let (finished, done) = std::sync::mpsc::channel();
        *TEST_WRITE_GATE.lock().unwrap_or_else(|e| e.into_inner()) = Some(gate);
        *TEST_WRITE_ENTERED.lock().unwrap_or_else(|e| e.into_inner()) = Some(started);
        *TEST_WRITE_FINISHED
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(finished);
        TEST_WRITE_TIMEOUT_MS.store(timeout_ms, std::sync::atomic::Ordering::SeqCst);
        Self {
            release: Some(release),
            entered,
            done: Some(done),
        }
    }

    pub(crate) fn wait_until_entered(&self) {
        self.entered
            .recv_timeout(Duration::from_secs(5))
            .expect("the synthetic write entered its gate");
    }

    pub(crate) fn finish(&mut self) {
        self.release.take();
        self.done
            .as_ref()
            .unwrap()
            .recv_timeout(Duration::from_secs(5))
            .expect("terminal completion and exclusion release");
        self.done.take();
    }
}

#[cfg(test)]
impl Drop for TestWritePause {
    fn drop(&mut self) {
        self.release.take();
        if let Some(done) = self.done.take() {
            if done.recv_timeout(Duration::from_secs(5)).is_err() {
                eprintln!(
                    "credential test could not drain its blocking write; refusing fixture teardown"
                );
                std::process::abort();
            }
        }
        crate::credentials::TEST_WRITE_TIMEOUT_MS.store(0, std::sync::atomic::Ordering::SeqCst);
        crate::credentials::TEST_WRITE_GATE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        crate::credentials::TEST_WRITE_ENTERED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        crate::credentials::TEST_WRITE_FINISHED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }
}

#[cfg(test)]
pub(crate) struct TestEnvRestore(Vec<(&'static str, Option<std::ffi::OsString>)>);

#[cfg(test)]
impl TestEnvRestore {
    pub(crate) fn capture() -> Self {
        Self(
            [
                "MAILVAULT_TEST_CREDENTIALS",
                "MAILVAULT_TEST_AI_KEY",
                "MAILVAULT_TEST_PGP_KEYS",
                "MAILVAULT_TEST_SMIME_KEYS",
            ]
            .into_iter()
            .map(|key| (key, std::env::var_os(key)))
            .collect(),
        )
    }
}

#[cfg(test)]
impl Drop for TestEnvRestore {
    fn drop(&mut self) {
        for (key, value) in self.0.drain(..) {
            match value {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// `cargo test` must never raise a keychain prompt. Opening an entry reads
    /// nothing, so this is safe to run even when it fails.
    #[test]
    fn a_unit_test_never_opens_the_os_keychain() {
        let entry = open_entry(CREDENTIALS_KEY).unwrap();
        assert!(entry.get_credential().is::<crate::test_keychain::TestCredential>());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quiet_credential_admission_is_immediate_busy_without_backend_io() {
        let _env = test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore = TestEnvRestore::capture();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.json");
        std::fs::write(&path, json!({"acct-1":sample_account_json()}).to_string()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &path);
        let backend = TestKeychainGuard::install(path);
        let state = DaemonState::for_test(dir.path().join("mail"), dir.path().to_path_buf(), true);
        let held = APP_WRITE.lock().await;
        let result = tokio::time::timeout(
            Duration::from_millis(100),
            change_credentials_quiet(&state, CredChange::Delete(vec!["acct-1".to_string()])),
        )
        .await;
        drop(held);
        assert!(matches!(result, Ok(Err(CredError::Busy))));
        assert!(backend.0.modes.lock().unwrap().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn s24_minor_interactive_serializer_wait_clips_to_remaining_deadline() {
        let _env = test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore = TestEnvRestore::capture();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.json");
        std::fs::write(&path, json!({"acct-1":sample_account_json()}).to_string()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &path);
        let backend = TestKeychainGuard::install(path);
        let state = DaemonState::for_test(dir.path().join("mail"), dir.path().to_path_buf(), true);
        let held = APP_WRITE.lock().await;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(500);
        let mut pending = tokio::spawn(async move {
            change_credentials_mode(&state,
                CredentialOp::Change(CredChange::Delete(vec!["acct-1".into()])),
                None, None, Interaction::Interactive, None, Some(deadline)).await
        });
        let observed = tokio::time::timeout(Duration::from_millis(1200), &mut pending).await;
        let clipped = observed.is_ok();
        drop(held);
        let result = match observed {
            Ok(joined) => joined.unwrap(),
            Err(_) => pending.await.unwrap(),
        };
        let category = result.err().map(|error| error.catalog_key());
        let modes = backend.0.modes.lock().unwrap().clone();
        assert!(clipped && category == Some("errors.keychainBusy") && modes.is_empty(),
            "S24_MINOR_SERIALIZER_CLIP: clipped={clipped} category={category:?} modes={modes:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn s24_minor_interactive_read_wait_clips_to_remaining_deadline() {
        let _env = test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore = TestEnvRestore::capture();
        // The synthetic read cannot clear the gate after guarded times out.
        // Keep the timeout observable through the assertions, then restore it
        // before another credential fixture takes the shared test lock.
        struct ClearCredentialGate;
        impl Drop for ClearCredentialGate {
            fn drop(&mut self) {
                GATE.clear(CREDENTIALS_KEY);
            }
        }
        let _clear_credential_gate = ClearCredentialGate;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.json");
        std::fs::write(&path, json!({"acct-1":sample_account_json()}).to_string()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &path);
        let backend = TestKeychainGuard::install(path);
        let (release, gate) = std::sync::mpsc::channel();
        let (captured, entered) = std::sync::mpsc::channel();
        let (finished, completed) = std::sync::mpsc::channel();
        *backend.0.shared.gate.lock().unwrap() = Some(gate);
        *backend.0.shared.captured.lock().unwrap() = Some(captured);
        *backend.0.shared.finished.lock().unwrap() = Some(finished);
        let state = DaemonState::for_test(dir.path().join("mail"), dir.path().to_path_buf(), true);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        let mut pending = tokio::spawn(async move {
            change_credentials_mode(&state,
                CredentialOp::Change(CredChange::Delete(vec!["acct-1".into()])),
                None, None, Interaction::Interactive, None, Some(deadline)).await
        });
        entered.recv_timeout(Duration::from_secs(5)).expect("real credential read entered");
        let observed = tokio::time::timeout(Duration::from_secs(2), &mut pending).await;
        let clipped = observed.is_ok();
        drop(release);
        completed.recv_timeout(Duration::from_secs(5)).expect("actual credential read drained");
        let result = match observed {
            Ok(joined) => joined.unwrap(),
            Err(_) => pending.await.unwrap(),
        };
        let category = result.err().map(|error| error.catalog_key());
        let modes = backend.0.modes.lock().unwrap().clone();
        let active = backend.0.shared.active.load(std::sync::atomic::Ordering::SeqCst);
        assert!(clipped && category == Some("errors.keychainUnavailable")
            && modes == vec![("read", true)] && active == 0,
            "S24_MINOR_READ_CLIP: clipped={clipped} category={category:?} modes={modes:?} active={active}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn s24_minor_started_write_wait_clips_but_keeps_actual_child() {
        let _env = test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore = TestEnvRestore::capture();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.json");
        std::fs::write(&path, json!({"a":json!({"id":"a","email":"a@example.test",
            "imapHost":"h","password":"synthetic"}).to_string()}).to_string()).unwrap();
        std::fs::write(dir.path().join("accounts.json"),
            json!([{"id":"a","email":"a@example.test","imapHost":"h"}]).to_string()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &path);
        let backend = TestKeychainGuard::install(path.clone());
        let state = DaemonState::for_test(dir.path().join("mail"), dir.path().to_path_buf(), true);
        state.account_lifecycle.seed(
            &mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(dir.path())).unwrap());
        let mut paused = TestWritePause::arm_with_timeout(0);
        let timed_out = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = Arc::clone(&timed_out);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let mut pending = tokio::spawn(async move {
            change_credentials_mode(&state,
                CredentialOp::Change(CredChange::Delete(vec!["a".into()])),
                None, None, Interaction::Interactive, Some(flag), Some(deadline)).await
        });
        paused.wait_until_entered();
        let clipped = tokio::time::timeout(Duration::from_secs(3), async {
            while !timed_out.load(std::sync::atomic::Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
        }).await.is_ok();
        let held_until_release = !pending.is_finished() && APP_WRITE.try_lock().is_err()
            && serde_json::from_slice::<HashMap<String, String>>(&std::fs::read(&path).unwrap())
                .unwrap().contains_key("a");
        paused.finish();
        let result = pending.await.unwrap();
        let category = result.err().map(|error| error.catalog_key());
        let persisted = serde_json::from_slice::<HashMap<String, String>>(&std::fs::read(&path).unwrap())
            .unwrap().contains_key("a");
        let modes = backend.0.modes.lock().unwrap().clone();
        assert!(clipped && held_until_release && category == Some("errors.keychainWriteFailed")
            && !persisted && modes == vec![("read", true), ("write", true)],
            "S24_MINOR_WRITE_CLIP: clipped={clipped} held_until_release={held_until_release} \
             category={category:?} target_persisted={persisted} modes={modes:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn s24_minor_no_deadline_interactive_write_keeps_success_and_failure() {
        let _env = test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore = TestEnvRestore::capture();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.json");
        std::fs::write(&path, json!({"a":json!({"id":"a","email":"a@example.test",
            "imapHost":"h","password":"synthetic"}).to_string()}).to_string()).unwrap();
        std::fs::write(dir.path().join("accounts.json"),
            json!([{"id":"a","email":"a@example.test","imapHost":"h"}]).to_string()).unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &path);
        let backend = TestKeychainGuard::install(path.clone());
        let state = DaemonState::for_test(dir.path().join("mail"), dir.path().to_path_buf(), true);
        state.account_lifecycle.seed(
            &mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(dir.path())).unwrap());
        let updated = change_credentials_mode(&state,
            CredentialOp::Change(CredChange::Update { id:"a".into(),
                fields:json!({"name":"changed"}).as_object().unwrap().clone(), chain:None }),
            None, None, Interaction::Interactive, None, None).await.is_ok();
        let after_success = std::fs::read(&path).unwrap();
        backend.0.fail_write.store(true, std::sync::atomic::Ordering::SeqCst);
        let failed = change_credentials_mode(&state,
            CredentialOp::Change(CredChange::Delete(vec!["a".into()])),
            None, None, Interaction::Interactive, None, None).await;
        let failure = failed.err().map(|error| error.catalog_key());
        let after_failure = std::fs::read(&path).unwrap();
        let stored: HashMap<String, String> = serde_json::from_slice(&after_failure).unwrap();
        let renamed = stored.get("a").and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .is_some_and(|row| row["name"] == "changed");
        let modes = backend.0.modes.lock().unwrap().clone();
        assert!(updated && failure == Some("errors.keychainWriteFailed")
            && after_success == after_failure && renamed
            && modes == vec![("read", true), ("write", true), ("read", true), ("write", true)],
            "S24_MINOR_NORMAL_WRITE: updated={updated} failure={failure:?} \
             bytes_preserved={} renamed={renamed} modes={modes:?}", after_success == after_failure);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelled_caller_retains_serializer_until_backend_returns() {
        let _env = test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore = TestEnvRestore::capture();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.json");
        std::fs::write(
            &path,
            json!({"a":json!({"id":"a","email":"a@example.test","imapHost":"h"}).to_string()})
                .to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.path().join("accounts.json"),
            json!([{"id":"a","email":"a@example.test","imapHost":"h"}]).to_string(),
        )
        .unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &path);
        let (release, gate) = std::sync::mpsc::channel();
        let (started, entered) = std::sync::mpsc::channel();
        let (done, completed) = std::sync::mpsc::channel();
        *TEST_WRITE_GATE.lock().unwrap() = Some(gate);
        *TEST_WRITE_ENTERED.lock().unwrap() = Some(started);
        *TEST_BACKEND_FINISHED.lock().unwrap() = Some(done);
        // Reverse Drop order always opens the backend before draining it.
        let _drain = TestTaskDrain(completed);
        let release = release;
        let state = DaemonState::for_test(dir.path().join("mail"), dir.path().to_path_buf(), true);
        state.account_lifecycle.seed(
            &mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(dir.path()))
                .unwrap(),
        );
        let owned = Arc::clone(&state);
        let task = tokio::spawn(async move {
            change_credentials(
                &owned,
                CredChange::Update {
                    id: "a".into(),
                    fields: json!({"name":"changed"}).as_object().unwrap().clone(),
                    chain: None,
                },
            )
            .await
        });
        entered
            .recv_timeout(Duration::from_secs(5))
            .expect("backend entered");
        task.abort();
        let _ = task.await;
        let competing =
            change_credentials_quiet(&state, CredChange::Delete(vec!["missing".into()])).await;
        drop(release);
        let released = APP_WRITE.lock().await;
        drop(released);
        assert!(
            matches!(competing, Err(CredError::Busy)),
            "caller cancellation must not release an active backend serializer"
        );
    }

    /// Mirrors the shape the app (`store_credentials`) and the e2e harness
    /// (`tests/e2e/mockImap.js` `mockAccount()`/`seedAccounts()`) actually
    /// write: `{ accountId: JSON.stringify(account) }`, where the account
    /// object's own field names are already `ImapConfig`'s renamed fields
    /// (imapHost/imapPort/imapSecure/...), not a wrapped `imapConfig` object.
    fn sample_account_json() -> String {
        serde_json::json!({
            "id": "acct-1",
            "email": "user@example.com",
            "password": "hunter2",
            "imapHost": "imap.example.com",
            "imapPort": 993,
            "imapSecure": true,
            "authType": "password",
            "createdAt": "2026-01-01T00:00:00.000Z",
        })
        .to_string()
    }

    /// Both cases share one test (rather than one `#[test]` each) — simpler
    /// than taking `test_env_lock()` twice for two tiny cases. The lock itself
    /// (see `test_env_lock` above) exists because `MAILVAULT_TEST_CREDENTIALS`
    /// is a process-global env var and cargo runs a crate's tests on parallel
    /// threads: without it, this test and `server.rs`'s RPC-level
    /// `sync_now_authenticates_via_resolved_credentials_not_the_payload` test
    /// (Task 5.2) — which also sets this var, to a different path — could race.
    #[test]
    fn resolve_account_credentials_uses_the_test_file_bypass() {
        let _guard = test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore_env = TestEnvRestore::capture();

        let mut blob = HashMap::new();
        blob.insert("acct-1".to_string(), sample_account_json());

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("credentials.json");
        let mut file = std::fs::File::create(&path).unwrap();
        file.write_all(serde_json::to_string(&blob).unwrap().as_bytes())
            .unwrap();
        std::env::set_var("MAILVAULT_TEST_CREDENTIALS", &path);

        let config = resolve_account_credentials("acct-1").expect("should resolve");
        assert_eq!(config.email, "user@example.com");
        assert_eq!(config.password.as_deref(), Some("hunter2"));
        assert_eq!(config.host, "imap.example.com");

        let err = resolve_account_credentials("acct-does-not-exist")
            .expect_err("should error for missing account");
        assert!(err.contains("acct-does-not-exist"));

        std::env::remove_var("MAILVAULT_TEST_CREDENTIALS");
    }

    fn gate_with_events() -> (
        KeychainGate,
        tokio::sync::broadcast::Receiver<std::sync::Arc<str>>,
    ) {
        let gate = KeychainGate::new();
        let bus = EventBus::new(crate::events::CAPACITY);
        let _ = gate.events.set(bus.clone());
        let rx = bus.subscribe();
        (gate, rx)
    }

    fn payloads(rx: &mut tokio::sync::broadcast::Receiver<std::sync::Arc<str>>) -> Vec<Value> {
        std::iter::from_fn(|| rx.try_recv().ok())
            .map(|line| {
                mailvault_core::daemon_ipc::parse_event(&line)
                    .expect("an event line")
                    .1
            })
            .collect()
    }

    /// One event per transition, so the app raises its dialog once, not on
    /// every failed read; the first reason sticks until the item clears.
    #[test]
    fn the_gate_emits_on_transitions_only() {
        let (gate, mut rx) = gate_with_events();

        gate.block(CREDENTIALS_KEY, "locked");
        gate.block(CREDENTIALS_KEY, "timeout");
        assert!(gate.is_blocked());
        assert_eq!(gate.status()["reason"], json!("locked"));
        gate.clear(CREDENTIALS_KEY);
        gate.clear(CREDENTIALS_KEY);

        assert_eq!(
            payloads(&mut rx),
            vec![
                json!({"blocked": true, "reason": "locked"}),
                json!({"blocked": false})
            ]
        );
        assert_eq!(gate.status(), json!({"blocked": false}));
    }

    /// The app's blob can prompt while the daemon's own AI key reads fine. A
    /// gate any successful read cleared would flap on every AI read, and each
    /// re-block would bring the dialog back after "Later".
    #[test]
    fn another_item_reading_fine_does_not_clear_a_blocked_one() {
        let (gate, mut rx) = gate_with_events();

        gate.block(CREDENTIALS_KEY, "denied");
        gate.clear(AI_ENDPOINT_KEY_ENTRY);
        assert!(gate.is_blocked(), "the blob is still refused");
        assert_eq!(
            payloads(&mut rx),
            vec![json!({"blocked": true, "reason": "denied"})]
        );

        gate.block(AI_ENDPOINT_KEY_ENTRY, "timeout");
        assert_eq!(
            gate.status()["reason"],
            json!("denied"),
            "the earliest item's reason"
        );
        gate.clear(CREDENTIALS_KEY);
        assert!(gate.is_blocked());
        assert_eq!(gate.status()["reason"], json!("timeout"));
        assert!(
            payloads(&mut rx).is_empty(),
            "no flip while any item stays blocked"
        );

        gate.clear(AI_ENDPOINT_KEY_ENTRY);
        assert!(!gate.is_blocked());
        assert_eq!(payloads(&mut rx), vec![json!({"blocked": false})]);
    }

    /// Blocked: probes on the clock, never interactively, until the reader
    /// answers, then clears and wakes. Clear: no probe at all until something
    /// blocks again.
    #[tokio::test]
    async fn the_watcher_probes_only_while_blocked_and_never_prompts() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let gate: &'static KeychainGate = Box::leak(Box::new(KeychainGate::new()));
        let probes: &'static AtomicUsize = Box::leak(Box::new(AtomicUsize::new(0)));
        let prompted: &'static AtomicUsize = Box::leak(Box::new(AtomicUsize::new(0)));
        let clears: &'static AtomicUsize = Box::leak(Box::new(AtomicUsize::new(0)));
        // The keychain answers on the third read.
        let reader = move |item: &'static str, interactive: bool| async move {
            if interactive {
                prompted.fetch_add(1, Ordering::SeqCst);
            }
            if probes.fetch_add(1, Ordering::SeqCst) + 1 >= 3 {
                gate.clear(item);
            }
        };
        let until_clear = || async {
            tokio::time::timeout(Duration::from_secs(5), async {
                while gate.is_blocked() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
        };

        gate.block("blob", "timeout");
        let watcher = tokio::spawn(watch(gate, reader, Duration::from_millis(10), move || {
            clears.fetch_add(1, Ordering::SeqCst);
        }));

        until_clear()
            .await
            .expect("the watcher clears the gate once the reader answers");
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(probes.load(Ordering::SeqCst), 3);
        assert_eq!(
            prompted.load(Ordering::SeqCst),
            0,
            "a probe while blocked must not raise macOS's prompt"
        );
        assert_eq!(
            clears.load(Ordering::SeqCst),
            1,
            "the clear wakes the scheduled worker once"
        );

        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(
            probes.load(Ordering::SeqCst),
            3,
            "no polling while the gate is clear"
        );

        gate.block("blob", "denied");
        until_clear().await.expect("a new block wakes the watcher");
        assert_eq!(probes.load(Ordering::SeqCst), 4);
        assert_eq!(prompted.load(Ordering::SeqCst), 0);
        watcher.abort();
    }

    /// Unlock brings macOS's dialog back before any item read (a process that
    /// cancelled a prompt is not prompted again by the reads), and a cancelled
    /// dialog answers at once without reading.
    #[tokio::test]
    async fn retry_unlocks_the_keychain_before_it_reads() {
        let order = std::sync::Mutex::new(Vec::new());
        let gate = KeychainGate::new();
        let result = retry_with(
            &gate,
            async {
                order.lock().unwrap().push("unlock");
                Ok(())
            },
            async { order.lock().unwrap().push("read") },
        )
        .await;
        assert_eq!(*order.lock().unwrap(), vec!["unlock", "read"]);
        assert_eq!(result, json!({"ok": true}));

        order.lock().unwrap().clear();
        gate.block("blob", "timeout");
        let result = retry_with(
            &gate,
            async {
                order.lock().unwrap().push("unlock");
                Err("denied".to_string())
            },
            async { order.lock().unwrap().push("read") },
        )
        .await;
        assert_eq!(
            *order.lock().unwrap(),
            vec!["unlock"],
            "a cancelled unlock reads nothing"
        );
        assert_eq!(result, json!({"ok": false, "reason": "denied"}));

        let result = retry_with(&gate, async { Ok(()) }, async {}).await;
        assert_eq!(
            result,
            json!({"ok": false, "reason": "timeout"}),
            "unlocked, but an item still refuses"
        );
    }

    /// Only the read that finds the gate clear may prompt; once blocked,
    /// background reads fail fast (`keychain.retry` passes `true` itself).
    #[test]
    fn only_a_read_that_finds_the_gate_clear_may_prompt() {
        let gate = KeychainGate::new();
        assert!(gate.may_prompt(), "the first read discovers the problem");
        gate.block("blob", "timeout");
        assert!(!gate.may_prompt(), "later reads while blocked stay quiet");
        gate.clear("blob");
        assert!(gate.may_prompt());
    }

    type Started = std::sync::Arc<std::sync::Mutex<Vec<bool>>>;

    async fn until_started(started: &Started, n: usize) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while started.lock().unwrap().len() < n {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .expect("the read started");
    }

    /// A read parked on a prompt must not be joined by a second thread: the
    /// next caller waits on the same read and gets its result, and a fresh
    /// read starts only once that one has returned.
    #[tokio::test]
    async fn a_read_already_out_is_joined_not_started_again() {
        let flight: &'static SingleFlight<u32> = Box::leak(Box::new(SingleFlight::new()));
        let started = Started::default();
        let (release, parked) = std::sync::mpsc::channel::<()>();

        let s = started.clone();
        let first = tokio::spawn(flight.read(true, move |interactive| {
            s.lock().unwrap().push(interactive);
            let _ = parked.recv();
            Ok(7)
        }));
        until_started(&started, 1).await;
        let s = started.clone();
        let second = tokio::spawn(flight.read(false, move |interactive| {
            s.lock().unwrap().push(interactive);
            Ok(8)
        }));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!second.is_finished(), "the probe waits on the parked read");

        release.send(()).unwrap();
        assert_eq!(first.await.unwrap(), Ok(7));
        assert_eq!(
            second.await.unwrap(),
            Ok(7),
            "the probe shares the first read's result"
        );
        assert_eq!(
            *started.lock().unwrap(),
            vec![true],
            "one blocking thread, not two"
        );

        assert_eq!(
            flight.read(false, |_| Ok(9)).await,
            Ok(9),
            "once it returned, the next read is a fresh one"
        );
    }

    /// A retry the user asked for gets its prompt even when a background
    /// probe's quiet read is out: it waits that one out, then reads itself.
    #[tokio::test]
    async fn an_interactive_read_is_not_answered_by_a_quiet_one() {
        let flight: &'static SingleFlight<u32> = Box::leak(Box::new(SingleFlight::new()));
        let started = Started::default();
        let (release, parked) = std::sync::mpsc::channel::<()>();

        let s = started.clone();
        let probe = tokio::spawn(flight.read(false, move |interactive| {
            s.lock().unwrap().push(interactive);
            let _ = parked.recv();
            Ok(1)
        }));
        until_started(&started, 1).await;
        let s = started.clone();
        let retry = tokio::spawn(flight.read(true, move |interactive| {
            s.lock().unwrap().push(interactive);
            Ok(2)
        }));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !retry.is_finished(),
            "one read per item at a time, even for a retry"
        );

        release.send(()).unwrap();
        assert_eq!(probe.await.unwrap(), Ok(1));
        assert_eq!(
            retry.await.unwrap(),
            Ok(2),
            "the retry's own read, not the probe's answer"
        );
        assert_eq!(*started.lock().unwrap(), vec![false, true]);
    }

    /// A test fixture writes the blob outside the native writer and bumps
    /// the generation. An already started keychain read may hold the old
    /// blob, so a subsequent native write must wait it out and read again.
    #[tokio::test]
    async fn a_write_after_an_external_fixture_change_reads_fresh_blob() {
        let _guard = test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore_env = TestEnvRestore::capture();
        let dir = std::env::temp_dir().join(format!("mv-cred-notice-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = crate::state::DaemonState::for_test(dir.clone(), dir, true);
        let blob = |v: &str| Some(HashMap::from([("acct-1".to_string(), v.to_string())]));

        let started = Started::default();
        let (release, parked) = std::sync::mpsc::channel::<()>();
        let s = started.clone();
        let stale =
            tokio::spawn(
                BLOB_READ.read_since(BLOB_READ.generation(), true, move |interactive| {
                    s.lock().unwrap().push(interactive);
                    let _ = parked.recv();
                    Ok(blob("before the fixture wrote"))
                }),
            );
        until_started(&started, 1).await;

        blob_written_elsewhere();
        crate::handlers::oauth2::credentials_written(&state);

        let s = started.clone();
        let write_read =
            tokio::spawn(
                BLOB_READ.read_since(BLOB_READ.generation(), true, move |interactive| {
                    s.lock().unwrap().push(interactive);
                    Ok(blob("what the fixture wrote"))
                }),
            );
        tokio::time::sleep(Duration::from_millis(50)).await;
        release.send(()).unwrap();
        assert_eq!(stale.await.unwrap(), Ok(blob("before the fixture wrote")));
        assert_eq!(
            write_read.await.unwrap(),
            Ok(blob("what the fixture wrote")),
            "the write reads the blob the fixture wrote"
        );
        assert_eq!(
            *started.lock().unwrap(),
            vec![true, true],
            "a fresh read after the parked one, never beside it"
        );
    }

    // ── Portable: the sealed store on the drive ─────────────────────────

    use mailvault_core::portable::{read_sealed, write_sealed, Secrets};
    use mailvault_core::transfer::crypto::{Params, MIN_M_KIB};

    const CHEAP: Params = Params {
        m_kib: MIN_M_KIB,
        t: 1,
        p: 1,
    };

    fn sealed_with_one_account(dir: &std::path::Path) -> SealedStore {
        let path = dir.join("credentials.sealed");
        let mut credentials = HashMap::new();
        credentials.insert("acct-1".to_string(), sample_account_json());
        write_sealed(
            &path,
            "drive passphrase",
            &Secrets {
                credentials,
                ai_endpoint_key: None,
            },
            CHEAP,
        )
        .unwrap();
        SealedStore::new(path, CHEAP)
    }

    #[test]
    fn only_a_portable_root_gets_the_sealed_backend() {
        let root = std::path::Path::new("/Volumes/USB/MailVault Data");
        assert_eq!(
            sealed_store_path(Some(root)),
            Some(root.join("data").join("credentials.sealed"))
        );
        assert_eq!(
            sealed_store_path(None),
            None,
            "an installed copy keeps the OS keychain"
        );
    }

    #[test]
    fn save_if_absent_keeps_existing_record_bytes() {
        let old = "{ \"id\": \"a\", \"password\": \"synthetic-original\" }";
        let mut blob = HashMap::from([("a".to_string(), old.to_string())]);
        let records = HashMap::from([
            ("a".to_string(), "{}".to_string()),
            ("b".to_string(), "{}".to_string()),
        ]);
        assert_eq!(
            apply_change(&mut blob, &CredChange::SaveIfAbsent(records)).unwrap(),
            vec!["b"]
        );
        assert_eq!(blob["a"], old);
        assert_eq!(blob["b"], "{}");
    }

    #[test]
    fn sealed_per_record_changes_refuse_locked_and_keep_unrelated_records() {
        let dir = tempfile::tempdir().unwrap();
        let store = sealed_with_one_account(dir.path());
        let before = std::fs::read(store.path()).unwrap();
        let change = CredChange::Save(HashMap::from([("acct-2".to_string(), "{}".to_string())]));
        assert_eq!(
            store.change_credentials(|blob| apply_change(blob, &change)),
            Err(CredError::Unavailable)
        );
        assert_eq!(std::fs::read(store.path()).unwrap(), before);
        store.unlock("drive passphrase").unwrap();
        assert_eq!(
            store
                .change_credentials(|blob| apply_change(blob, &change))
                .unwrap(),
            vec!["acct-2"]
        );
        let disk = read_sealed(store.path(), "drive passphrase").unwrap();
        assert_eq!(disk.credentials["acct-1"], sample_account_json());
        assert_eq!(disk.credentials["acct-2"], "{}");
        let before = std::fs::read(store.path()).unwrap();
        assert!(store
            .change_credentials(|blob| apply_change(blob, &change))
            .unwrap()
            .is_empty());
        assert_eq!(
            std::fs::read(store.path()).unwrap(),
            before,
            "a sealed no-op does not rewrite the file"
        );
    }

    #[test]
    fn a_locked_store_neither_answers_nor_takes_a_write() {
        let dir = tempfile::tempdir().unwrap();
        let store = sealed_with_one_account(dir.path());
        assert!(store.is_locked());
        assert!(store.secrets().unwrap_err().starts_with(E_PORTABLE_LOCKED));
        // A write now would replace every account with whatever the caller
        // happened to hold: refused, and the file is untouched.
        let before = std::fs::read(dir.path().join("credentials.sealed")).unwrap();
        assert!(store
            .set_credentials(HashMap::new())
            .unwrap_err()
            .starts_with(E_PORTABLE_LOCKED));
        assert_eq!(
            std::fs::read(dir.path().join("credentials.sealed")).unwrap(),
            before
        );
    }

    #[test]
    fn s23_fix1_duplicate_stored_fields_keep_typed_parser_refusal() {
        let mut accepted = Vec::new();
        for (kind, raw) in [
            (
                "imap",
                r#"{"email":"a@example.test","imapHost":"one.test","imapHost":"two.test"}"#,
            ),
            (
                "graph",
                r#"{"email":"a@example.test","email":"b@example.test","authType":"oauth2","oauth2Transport":"graph"}"#,
            ),
        ] {
            let blob = HashMap::from([("a".to_string(), raw.to_string())]);
            match account_from_blob(&blob, "a") {
                Ok(_) => accepted.push(kind),
                Err(error) => assert!(error.contains("duplicate field"), "{error}"),
            }
        }
        assert!(
            accepted.is_empty(),
            "duplicate fields accepted: {accepted:?}"
        );
    }

    #[test]
    fn unlock_takes_the_right_passphrase_only() {
        let dir = tempfile::tempdir().unwrap();
        let store = sealed_with_one_account(dir.path());
        let err = store.unlock("wrong passphrase").unwrap_err();
        assert!(
            err.starts_with(mailvault_core::portable::E_PASSPHRASE),
            "{err}"
        );
        assert!(store.is_locked());

        store.unlock("drive passphrase").unwrap();
        assert!(!store.is_locked());
        let blob = store.secrets().unwrap().credentials;
        assert_eq!(
            account_from_blob(&blob, "acct-1")
                .unwrap()
                .password
                .as_deref(),
            Some("hunter2")
        );

        store.lock();
        assert!(store.is_locked(), "lock forgets the key");
    }

    #[test]
    fn a_write_while_unlocked_is_sealed_to_the_drive() {
        let dir = tempfile::tempdir().unwrap();
        let store = sealed_with_one_account(dir.path());
        store.unlock("drive passphrase").unwrap();
        let mut blob = store.secrets().unwrap().credentials;
        blob.insert("acct-2".to_string(), sample_account_json());
        store.set_credentials(blob).unwrap();
        store.set_ai_key(Some("sk-portable".to_string())).unwrap();

        let on_disk =
            read_sealed(&dir.path().join("credentials.sealed"), "drive passphrase").unwrap();
        assert_eq!(on_disk.credentials.len(), 2);
        assert_eq!(on_disk.ai_endpoint_key.as_deref(), Some("sk-portable"));
    }

    #[test]
    fn changing_the_passphrase_needs_the_old_one_and_reseals() {
        let dir = tempfile::tempdir().unwrap();
        let store = sealed_with_one_account(dir.path());
        assert!(store
            .change_passphrase("wrong passphrase", "new passphrase")
            .is_err());
        store
            .change_passphrase("drive passphrase", "new passphrase")
            .unwrap();

        let path = dir.path().join("credentials.sealed");
        assert!(read_sealed(&path, "drive passphrase").is_err());
        assert_eq!(
            read_sealed(&path, "new passphrase")
                .unwrap()
                .credentials
                .len(),
            1
        );
    }

    #[test]
    fn unlocking_a_drive_with_no_store_yet_starts_an_empty_one() {
        let dir = tempfile::tempdir().unwrap();
        let store = SealedStore::new(dir.path().join("credentials.sealed"), CHEAP);
        store.unlock("first passphrase").unwrap();
        assert!(store.secrets().unwrap().credentials.is_empty());
        assert!(read_sealed(&dir.path().join("credentials.sealed"), "first passphrase").is_ok());
    }

    #[tokio::test]
    async fn ai_endpoint_key_round_trips_through_the_test_file_bypass() {
        let _guard = test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _restore_env = TestEnvRestore::capture();

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ai_key");
        std::env::set_var("MAILVAULT_TEST_AI_KEY", &path);

        assert_eq!(
            resolve_ai_endpoint_key_guarded().await.unwrap(),
            None,
            "nothing stored yet reads as None, not an error"
        );

        store_ai_endpoint_key_guarded("sk-test-123".to_string())
            .await
            .unwrap();
        assert_eq!(
            resolve_ai_endpoint_key_guarded().await.unwrap().as_deref(),
            Some("sk-test-123")
        );

        std::env::remove_var("MAILVAULT_TEST_AI_KEY");
    }
}
