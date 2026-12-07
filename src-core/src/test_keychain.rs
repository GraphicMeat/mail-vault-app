//! A stand-in for the OS keychain, debug and test builds only: `MAILVAULT_TEST_KEYCHAIN`.
//!
//! - `memory`: an empty store in this process. A unit-test build uses it when
//!   the variable is not set, so `cargo test` never raises a keychain prompt.
//! - a file path: a JSON object of entry name to secret, filled in beforehand
//!   or not there yet, which the app and its daemon share.
//! - `real`: the OS keychain, also in a unit-test build.
//!
//! Not a module of core: the app and the daemon include it by `#[path]`, since
//! only they link `keyring` on every desktop platform.

use keyring::credential::{Credential, CredentialApi, CredentialBuilderApi, CredentialPersistence};
use keyring::{Error, Result};
use std::any::Any;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Once};

pub(crate) const VAR: &str = "MAILVAULT_TEST_KEYCHAIN";

type Secrets = BTreeMap<String, String>;

#[derive(Debug, Default)]
pub(crate) struct Store {
    /// `None` keeps the secrets in `held` only.
    file: Option<PathBuf>,
    held: Mutex<Secrets>,
}

fn failed(e: impl std::error::Error + Send + Sync + 'static) -> Error {
    Error::PlatformFailure(Box::new(e))
}

impl Store {
    /// The store a value of the variable names; `None` is the OS keychain.
    pub(crate) fn named(value: Option<&str>, unit_test: bool) -> Option<Self> {
        match value.filter(|v| !v.is_empty()) {
            Some("real") => None,
            Some("memory") => Some(Self::default()),
            Some(path) => Some(Self { file: Some(path.into()), ..Self::default() }),
            None => unit_test.then(Self::default),
        }
    }

    /// Run `f` over the secrets, and write them back when it says they changed.
    /// A file that does not parse is an error, never an empty store.
    fn with<R>(&self, f: impl FnOnce(&mut Secrets) -> (R, bool)) -> Result<R> {
        let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(path) = &self.file {
            *held = match std::fs::read_to_string(path) {
                Ok(json) => serde_json::from_str(&json).map_err(failed)?,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Secrets::new(),
                Err(e) => return Err(failed(e)),
            };
        }
        let (out, changed) = f(&mut held);
        if let (true, Some(path)) = (changed, &self.file) {
            // ponytail: no lock across processes; add one if app and daemon write at once.
            std::fs::write(path, serde_json::to_string(&*held).map_err(failed)?).map_err(failed)?;
        }
        Ok(out)
    }
}

#[derive(Debug)]
pub(crate) struct Builder(pub(crate) Arc<Store>);

impl CredentialBuilderApi for Builder {
    fn build(&self, _target: Option<&str>, _service: &str, user: &str) -> Result<Box<Credential>> {
        Ok(Box::new(TestCredential { store: Arc::clone(&self.0), name: user.to_owned() }))
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn persistence(&self) -> CredentialPersistence {
        CredentialPersistence::ProcessOnly
    }
}

#[derive(Debug)]
pub(crate) struct TestCredential {
    store: Arc<Store>,
    name: String,
}

impl CredentialApi for TestCredential {
    fn set_secret(&self, secret: &[u8]) -> Result<()> {
        let secret = String::from_utf8(secret.to_vec()).map_err(failed)?;
        self.store.with(|s| (drop(s.insert(self.name.clone(), secret)), true))
    }

    fn get_secret(&self) -> Result<Vec<u8>> {
        self.store.with(|s| (s.get(&self.name).cloned(), false))?.map(String::into_bytes).ok_or(Error::NoEntry)
    }

    fn delete_credential(&self) -> Result<()> {
        let gone = self.store.with(|s| {
            let gone = s.remove(&self.name);
            let changed = gone.is_some();
            (gone, changed)
        })?;
        gone.map(drop).ok_or(Error::NoEntry)
    }

    fn as_any(&self) -> &dyn Any {
        self
    }
}

/// Before every `keyring::Entry`: the first call swaps the backend when the
/// variable, or a unit-test build, asks for it.
pub(crate) fn install() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let value = std::env::var(VAR).ok();
        if let Some(store) = Store::named(value.as_deref(), cfg!(test)) {
            keyring::set_default_credential_builder(Box::new(Builder(Arc::new(store))));
            tracing::warn!("keyring: {VAR} is on, the OS keychain is not used");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(store: &Arc<Store>, name: &str) -> keyring::Entry {
        keyring::Entry::new_with_credential(Builder(Arc::clone(store)).build(None, "svc", name).unwrap())
    }

    #[test]
    fn the_variable_names_the_store_and_a_unit_test_defaults_to_memory() {
        assert!(Store::named(None, false).is_none(), "an ordinary debug run keeps the OS keychain");
        assert!(Store::named(Some(""), false).is_none());
        assert!(Store::named(Some("real"), true).is_none());
        assert!(Store::named(None, true).unwrap().file.is_none());
        assert!(Store::named(Some("memory"), false).unwrap().file.is_none());
        assert_eq!(Store::named(Some("/x/k.json"), false).unwrap().file, Some("/x/k.json".into()));
    }

    #[test]
    fn a_secret_is_read_back_through_another_entry_and_goes_when_deleted() {
        let store = Arc::new(Store::default());
        assert!(matches!(entry(&store, "a").get_password(), Err(Error::NoEntry)));
        entry(&store, "a").set_password("one").unwrap();
        assert_eq!(entry(&store, "a").get_password().unwrap(), "one");
        assert!(matches!(entry(&store, "b").get_password(), Err(Error::NoEntry)));
        entry(&store, "a").delete_credential().unwrap();
        assert!(matches!(entry(&store, "a").delete_credential(), Err(Error::NoEntry)));
    }

    #[test]
    fn a_filled_in_file_is_read_and_shared_and_a_broken_one_is_never_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keychain.json");
        std::fs::write(&path, r#"{"ai_endpoint_api_key":"sk-test"}"#).unwrap();
        let open = || Arc::new(Store::named(path.to_str(), false).unwrap());
        let (app, daemon) = (open(), open());
        assert_eq!(entry(&app, "ai_endpoint_api_key").get_password().unwrap(), "sk-test");
        entry(&app, "credentials").set_password("{}").unwrap();
        assert_eq!(entry(&daemon, "credentials").get_password().unwrap(), "{}");
        std::fs::write(&path, "not json").unwrap();
        assert!(entry(&app, "credentials").set_password("x").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "not json");
    }
}
