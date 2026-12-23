//! `mobile.fonts.{list,download,read,remove}`: the desktop's `fonts.*` (daemon `handlers/fonts.rs`)
//! on the phone, for Settings > Text and the fonts received mail is written in. Both run core's
//! `google_fonts_job`; the files live under `<data_dir>/fonts/`. `download` answers at once and
//! reports on `mobile.fonts.download`. Only catalogue families; no font installed on the phone.

use crate::db::{Engine, Shared};
use crate::events::FONTS_DOWNLOAD;
use crate::rpc::{parse, RpcError};
use mailvault_core::google_fonts::{self as gf, CatalogueEntry, FontError};
use mailvault_core::google_fonts_job as job;
use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, Weak};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Family {
    family: String,
}

fn root(engine: &Engine) -> Result<PathBuf, RpcError> {
    engine.shared().data_dir().map(gf::fonts_root).ok_or_else(|| RpcError::Internal("no data dir".into()))
}

fn entry(params: Value) -> Result<&'static CatalogueEntry, RpcError> {
    gf::find(&parse::<Family>(params)?.family).ok_or_else(|| RpcError::Invalid(FontError::Unknown.code().into()))
}

pub(crate) fn list(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    Ok(job::list(&root(engine)?))
}

pub(crate) fn download(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let entry = entry(params)?;
    Ok(job::download(&root(engine)?, entry, crate::sync::background_qos, Host(Arc::downgrade(engine.shared()))))
}

pub(crate) fn read(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let entry = entry(params)?;
    Ok(job::read(&root(engine)?, entry))
}

pub(crate) fn remove(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let entry = entry(params)?;
    Ok(job::remove(&root(engine)?, entry))
}

/// A download outlives no engine: its frames go nowhere once the engine is gone.
struct Host(Weak<Shared>);

impl job::Host for Host {
    fn background_qos(&self) {
        crate::sync::background_qos();
    }
    fn log(&self, line: &str) {
        if let Some(shared) = self.0.upgrade() {
            shared.log(line);
        }
    }
    fn emit(&self, payload: Value) {
        if let Some(shared) = self.0.upgrade() {
            shared.emit(FONTS_DOWNLOAD, payload);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MemorySecrets;
    use mailvault_core::google_fonts::{Fetch, FetchError};
    use serde_json::json;
    use std::sync::mpsc;
    use std::time::Duration;

    struct Fixture;

    impl Fetch for Fixture {
        fn get(&self, url: &str, _cap: usize) -> Result<Vec<u8>, FetchError> {
            match url {
                u if u.starts_with("https://fonts.googleapis.com/css2?family=Roboto") => {
                    Ok(include_bytes!("../../src-core/tests/fixtures/google_fonts_css2.css").to_vec())
                }
                u if u.starts_with("https://fonts.gstatic.com/") => Ok(b"wOF2\0\x01\0\0fake".to_vec()),
                _ => Err(FetchError::Status(404)),
            }
        }
    }

    /// "More fonts" on the phone did nothing: the engine had no fonts at all.
    #[test]
    fn a_font_is_downloaded_read_and_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(&tmp.path().join("data"), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
        let (tx, rx) = mpsc::channel();
        e.set_event_sink(move |name, payload| {
            if name == FONTS_DOWNLOAD {
                let _ = tx.send(payload);
            }
        });
        let empty = json!({ "fonts": [], "downloading": [] });
        assert_eq!(e.rpc("mobile.fonts.list", json!({})).unwrap(), empty);
        for method in ["download", "read", "remove"] {
            let err = e.rpc(&format!("mobile.fonts.{method}"), json!({ "family": "../../etc" })).unwrap_err();
            assert_eq!(err.code(), "INVALID", "{method}");
        }

        let roboto = gf::find("Roboto").unwrap();
        job::start(&root(&e).unwrap(), roboto, Box::new(|| Ok(Box::new(Fixture))), Host(Arc::downgrade(e.shared()))).unwrap();
        let done = loop {
            let p = rx.recv_timeout(Duration::from_secs(10)).expect("no outcome");
            if p["state"] != "downloading" {
                break p;
            }
        };
        assert_eq!((&done["state"], &done["family"]), (&json!("ready"), &json!("Roboto")));

        let family = json!({ "family": "Roboto" });
        assert_eq!(e.rpc("mobile.fonts.list", json!({})).unwrap()["fonts"][0]["family"], "Roboto");
        assert_eq!(e.rpc("mobile.fonts.download", family.clone()).unwrap()["state"], "ready");
        assert_eq!(e.rpc("mobile.fonts.read", family.clone()).unwrap()["faces"].as_array().unwrap().len(), 4);
        assert_eq!(e.rpc("mobile.fonts.remove", family.clone()).unwrap(), json!({ "removed": true }));
        assert_eq!(e.rpc("mobile.fonts.read", family).unwrap()["errorCode"], "E_FONT_MISSING");
        assert_eq!(e.rpc("mobile.fonts.list", json!({})).unwrap(), empty);
    }
}
