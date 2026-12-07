//! Trust-on-first-use certificate pinning for TLS to a loopback mail server
//! (Proton Mail Bridge on 127.0.0.1, which presents a self-signed cert).
//!
//! A loopback peer cannot be checked against the OS trust store, so its TLS
//! layer accepts the handshake without chain or hostname validation, and then
//! this module decides: the first time a loopback `host:port` is reached, the
//! SHA-256 of the leaf certificate it presented is recorded; every later
//! connection to that endpoint must present a leaf with exactly that hash, and
//! anything else is rejected before a password or token is sent. The TLS
//! handshake itself still proves the server holds the leaf's private key (the
//! handshake signature is verified on every backend), so a pinned leaf cannot
//! be replayed by someone without its key.
//!
//! Non-loopback hosts never come here: they keep full OS-trust validation.
//!
//! Pins persist in `<app data dir>/loopback-tls-pins.json`. A save that keeps
//! a server's host and port keeps its pin. Adding an account, or a save that
//! changes a host or port, forgets the pins of the endpoints it changes,
//! unless another account still uses them (the daemon's
//! `account_workflows::forget_changed_pins`). Removing the account and adding
//! it again is how a reinstalled bridge's new certificate gets trusted.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tracing::{debug, info, warn};

pub const FILE_NAME: &str = "loopback-tls-pins.json";

/// Lowercase hex SHA-256 of a certificate's DER bytes.
pub fn fingerprint(der: &[u8]) -> String {
    Sha256::digest(der).iter().map(|b| format!("{:02x}", b)).collect()
}

/// The pin key for a server: its configured host, lowercased, and port.
pub fn endpoint(host: &str, port: u16) -> String {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if host.contains(':') {
        format!("[{}]:{}", host, port)
    } else {
        format!("{}:{}", host, port)
    }
}

#[derive(Default, Serialize, Deserialize)]
struct PinFile {
    version: u32,
    /// endpoint -> lowercase hex SHA-256 of the pinned leaf certificate.
    pins: BTreeMap<String, String>,
}

/// The pins, loaded from `path` on first use. `None` path: memory only.
pub struct PinStore {
    path: Option<PathBuf>,
    /// `None` until loaded; `Some(Err)` when the file exists but cannot be read,
    /// which fails every check closed until an explicit `forget` rewrites it.
    pins: Mutex<Option<Result<BTreeMap<String, String>, String>>>,
}

impl PinStore {
    pub fn at(path: PathBuf) -> Self {
        Self { path: Some(path), pins: Mutex::new(None) }
    }

    pub fn in_memory() -> Self {
        Self { path: None, pins: Mutex::new(None) }
    }

    /// The process-wide store at `<app data dir>/loopback-tls-pins.json`
    /// (memory only if the data dir cannot be resolved).
    pub fn global() -> &'static PinStore {
        static STORE: OnceLock<PinStore> = OnceLock::new();
        STORE.get_or_init(|| match crate::paths::app_data_dir() {
            Ok(dir) => PinStore::at(dir.join(FILE_NAME)),
            Err(e) => {
                warn!("[tls-pin] no app data dir ({}), loopback certificate pins last for this run only", e);
                PinStore::in_memory()
            }
        })
    }

    fn load(&self) -> Result<BTreeMap<String, String>, String> {
        let Some(path) = &self.path else { return Ok(BTreeMap::new()) };
        match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice::<PinFile>(&bytes)
                .map(|f| f.pins)
                .map_err(|e| format!("the pinned certificate list {} is unreadable: {}", path.display(), e)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(e) => Err(format!("the pinned certificate list {} is unreadable: {}", path.display(), e)),
        }
    }

    fn save(&self, pins: &BTreeMap<String, String>) {
        let Some(path) = &self.path else { return };
        let file = PinFile { version: 1, pins: pins.clone() };
        let written = serde_json::to_vec_pretty(&file)
            .map_err(|e| e.to_string())
            .and_then(|bytes| {
                if let Some(dir) = path.parent() {
                    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                }
                crate::fsx::write_atomic(path, &bytes).map_err(|e| e.to_string())
            });
        if let Err(e) = written {
            // The pin still holds in memory for this run.
            warn!("[tls-pin] could not save {}: {}", path.display(), e);
        }
    }

    /// Accept `leaf_der` for `endpoint` only if it is the pinned leaf, or if
    /// nothing is pinned yet, in which case it becomes the pin. One lock covers
    /// the check and the insert, so parallel first connections agree.
    pub fn verify(&self, endpoint: &str, leaf_der: &[u8]) -> Result<(), String> {
        let got = fingerprint(leaf_der);
        let mut guard = self.pins.lock().unwrap_or_else(|e| e.into_inner());
        let pins = match guard.get_or_insert_with(|| self.load()) {
            Ok(pins) => pins,
            Err(e) => {
                // The path and the parser's words stay in the debug log.
                debug!("[tls-pin] {}", e);
                return Err(format!(
                    "The certificate of local server {} cannot be checked: the pinned certificate list is unreadable.",
                    endpoint
                ));
            }
        };
        match pins.get(endpoint) {
            Some(pinned) if *pinned == got => Ok(()),
            Some(pinned) => {
                // The fingerprints are for a debugging session, never the error text the app shows.
                debug!("[tls-pin] local server {} presented SHA-256 {}, pinned {}", endpoint, got, pinned);
                Err(format!(
                    "The certificate presented by local server {} does not match the one pinned for it. \
                     If the bridge was reinstalled, remove the account and add it again to trust its \
                     new certificate.",
                    endpoint
                ))
            }
            None => {
                info!("[tls-pin] pinned the certificate of local server {}", endpoint);
                debug!("[tls-pin] {} pinned at SHA-256 {}", endpoint, got);
                pins.insert(endpoint.to_string(), got);
                let snapshot = pins.clone();
                self.save(&snapshot);
                Ok(())
            }
        }
    }

    /// The pinned fingerprint for `endpoint`, if any.
    pub fn pinned(&self, endpoint: &str) -> Option<String> {
        let mut guard = self.pins.lock().unwrap_or_else(|e| e.into_inner());
        guard.get_or_insert_with(|| self.load()).as_ref().ok()?.get(endpoint).cloned()
    }

    /// Forget `endpoint`'s pin: its next connection pins afresh. An unreadable
    /// list is replaced (this is the user's explicit re-trust).
    pub fn forget(&self, endpoint: &str) {
        let mut guard = self.pins.lock().unwrap_or_else(|e| e.into_inner());
        let loaded = guard.get_or_insert_with(|| self.load());
        if loaded.is_err() {
            *loaded = Ok(BTreeMap::new());
        }
        let Ok(pins) = loaded else { unreachable!("replaced above") };
        if pins.remove(endpoint).is_some() {
            info!("[tls-pin] forgot the pinned certificate of local server {}", endpoint);
            let snapshot = pins.clone();
            self.save(&snapshot);
        }
    }
}

/// What `imap::tls::connect` checks a loopback peer's leaf against.
pub struct LoopbackPin<'a> {
    pub store: &'a PinStore,
    pub endpoint: String,
}

impl LoopbackPin<'static> {
    /// `host:port`'s pin in the process-wide store.
    pub fn global(host: &str, port: u16) -> Self {
        LoopbackPin { store: PinStore::global(), endpoint: endpoint(host, port) }
    }
}

impl LoopbackPin<'_> {
    pub fn verify(&self, leaf_der: &[u8]) -> Result<(), String> {
        self.store.verify(&self.endpoint, leaf_der)
    }
}

/// Forget the pins of the IMAP and SMTP endpoints `config` names: an account
/// added, or its server settings saved, re-trusts whatever certificate those
/// local servers present next.
pub fn forget_account_endpoints(config: &crate::imap::ImapConfig) {
    let store = PinStore::global();
    store.forget(&endpoint(&config.host, config.effective_port()));
    if let Some(smtp_host) = config.smtp_host.as_deref() {
        store.forget(&endpoint(smtp_host, config.smtp_port.unwrap_or(587)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &[u8] = b"leaf certificate A";
    const B: &[u8] = b"leaf certificate B";

    #[test]
    fn first_use_pins_then_only_that_leaf_passes() {
        let store = PinStore::in_memory();
        let ep = endpoint("127.0.0.1", 1143);
        assert_eq!(store.pinned(&ep), None);
        store.verify(&ep, A).expect("first use pins");
        assert_eq!(store.pinned(&ep), Some(fingerprint(A)));
        store.verify(&ep, A).expect("the pinned leaf passes");
        let err = store.verify(&ep, B).expect_err("another leaf is rejected");
        assert!(err.contains("certificate"), "{err}");
        assert!(err.contains("does not match the one pinned"), "{err}");
        assert!(!err.contains(&fingerprint(A)) && !err.contains(&fingerprint(B)), "no fingerprint in the error: {err}");
        assert!(!err.contains("SHA-256"), "{err}");
        assert_eq!(store.pinned(&ep), Some(fingerprint(A)), "a rejected leaf never replaces the pin");
    }

    #[test]
    fn forgetting_the_pin_lets_the_next_leaf_pin() {
        let store = PinStore::in_memory();
        let ep = endpoint("127.0.0.1", 1143);
        store.verify(&ep, A).unwrap();
        store.forget(&ep);
        store.verify(&ep, B).expect("a cleared endpoint pins afresh");
        store.verify(&ep, A).expect_err("and then holds the new pin");
    }

    #[test]
    fn pins_are_per_endpoint() {
        let store = PinStore::in_memory();
        store.verify(&endpoint("127.0.0.1", 1143), A).unwrap();
        store.verify(&endpoint("127.0.0.1", 1025), B).expect("another port is its own pin");
        store.verify(&endpoint("LOCALHOST", 1143), B).expect("another host name is its own pin");
        store.verify(&endpoint("localhost", 1143), A).expect_err("host is case-insensitive");
    }

    #[test]
    fn pins_survive_a_restart_and_a_cleared_pin_stays_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let ep = endpoint("127.0.0.1", 1143);
        PinStore::at(path.clone()).verify(&ep, A).unwrap();
        let reopened = PinStore::at(path.clone());
        assert_eq!(reopened.pinned(&ep), Some(fingerprint(A)));
        reopened.verify(&ep, B).expect_err("a restart keeps the pin");
        reopened.forget(&ep);
        PinStore::at(path).verify(&ep, B).expect("the forget was saved");
    }

    #[test]
    fn an_unreadable_list_fails_closed_until_forgotten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        std::fs::write(&path, b"not json").unwrap();
        let store = PinStore::at(path);
        let ep = endpoint("127.0.0.1", 1143);
        let err = store.verify(&ep, A).expect_err("no pin decision on an unreadable list");
        assert!(!err.contains(FILE_NAME) && !err.contains("expected"), "no path or parser text: {err}");
        store.forget(&ep);
        store.verify(&ep, A).expect("an explicit forget starts a fresh list");
    }

    #[test]
    fn ipv6_endpoints_are_bracketed() {
        assert_eq!(endpoint("::1", 1143), "[::1]:1143");
        assert_eq!(endpoint("[::1]", 1143), "[::1]:1143");
    }

    #[test]
    fn the_mismatch_reads_as_a_certificate_failure() {
        let store = PinStore::in_memory();
        let ep = endpoint("127.0.0.1", 1143);
        store.verify(&ep, A).unwrap();
        let err = store.verify(&ep, B).unwrap_err();
        assert_eq!(crate::net::classify_connection_error(&err).code(), "tls");
        let lower = err.to_lowercase();
        for word in ["auth", "refused", "timed out", "timeout", "token", "closed", "reset", "eof", "connection lost"] {
            assert!(!lower.contains(word), "{word:?} in {err}");
        }
    }
}
