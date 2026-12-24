//! `mobile.fonts.{list,download,read,remove}`: the desktop's `fonts.*` (daemon `handlers/fonts.rs`)
//! on the phone, for Settings > Text; received mail draws in the ones already here. Both run core's
//! `google_fonts_job`; the files live under `<data_dir>/fonts/`, a preview's under
//! `<data_dir>/font-previews/` for a week ([`purge_previews`], run by the bin's hourly sweep).
//! `download` answers at once and reports on `mobile.fonts.download`; it needs `origin: "settings"`
//! ([`job::FromSettings`]), so a mail never downloads a font. Only catalogue families; no font
//! installed on the phone.

use crate::db::{Engine, Shared};
use crate::events::FONTS_DOWNLOAD;
use crate::rpc::{parse, RpcError};
use mailvault_core::google_fonts::{self as gf, CatalogueEntry, FontError};
use mailvault_core::google_fonts_job as job;
use serde::Deserialize;
use serde_json::Value;
use std::path::Path;
use std::sync::{Arc, Weak};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Family {
    family: String,
    #[serde(default)]
    preview: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Download {
    family: String,
    #[serde(default)]
    preview: bool,
    #[serde(default)]
    origin: Option<String>,
}

fn root(engine: &Engine) -> Result<&Path, RpcError> {
    engine.shared().data_dir().ok_or_else(|| RpcError::Internal("no data dir".into()))
}

fn find(family: &str) -> Result<&'static CatalogueEntry, RpcError> {
    gf::find(family).ok_or_else(|| RpcError::Invalid(FontError::Unknown.code().into()))
}

/// The family named, and whether as a preview.
fn entry(params: Value) -> Result<(&'static CatalogueEntry, bool), RpcError> {
    let p: Family = parse(params)?;
    Ok((find(&p.family)?, p.preview))
}

/// Deletes the previews over a week old.
pub(crate) fn purge_previews(shared: &Shared) {
    if let Some(data) = shared.data_dir() {
        gf::purge_previews(&gf::previews_root(data), std::time::SystemTime::now());
    }
}

pub(crate) fn list(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    Ok(job::list(root(engine)?))
}

pub(crate) fn download(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Download = parse(params)?;
    let entry = find(&p.family)?;
    let asked = job::FromSettings::check(p.origin.as_deref())
        .ok_or_else(|| RpcError::Invalid(job::FromSettings::REFUSED.into()))?;
    Ok(job::download(asked, root(engine)?, entry, p.preview, crate::sync::background_qos, Host(Arc::downgrade(engine.shared()))))
}

pub(crate) fn read(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let (entry, preview) = entry(params)?;
    Ok(job::read(root(engine)?, entry, preview))
}

pub(crate) fn remove(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let (entry, _) = entry(params)?;
    Ok(job::remove(root(engine)?, entry))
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
        let empty = json!({ "fonts": [], "downloading": [], "previews": [], "previewing": [] });
        assert_eq!(e.rpc("mobile.fonts.list", json!({})).unwrap(), empty);
        for method in ["download", "read", "remove"] {
            let err = e.rpc(&format!("mobile.fonts.{method}"), json!({ "family": "../../etc" })).unwrap_err();
            assert_eq!(err.code(), "INVALID", "{method}");
        }

        let roboto = gf::find("Roboto").unwrap();
        job::start(root(&e).unwrap(), roboto, false, Box::new(|| Ok(Box::new(Fixture))), Host(Arc::downgrade(e.shared()))).unwrap();
        let done = loop {
            let p = rx.recv_timeout(Duration::from_secs(10)).expect("no outcome");
            if p["state"] != "downloading" {
                break p;
            }
        };
        assert_eq!((&done["state"], &done["family"], &done["preview"]), (&json!("ready"), &json!("Roboto"), &json!(false)));

        let family = json!({ "family": "Roboto" });
        assert_eq!(e.rpc("mobile.fonts.list", json!({})).unwrap()["fonts"][0]["family"], "Roboto");
        assert_eq!(e.rpc("mobile.fonts.download", json!({ "family": "Roboto", "origin": "settings" })).unwrap()["state"], "ready");
        assert_eq!(e.rpc("mobile.fonts.read", family.clone()).unwrap()["faces"].as_array().unwrap().len(), 4);
        assert_eq!(e.rpc("mobile.fonts.remove", family.clone()).unwrap(), json!({ "removed": true }));
        assert_eq!(e.rpc("mobile.fonts.read", family).unwrap()["errorCode"], "E_FONT_MISSING");
        assert_eq!(e.rpc("mobile.fonts.list", json!({})).unwrap(), empty);
    }

    /// Hack's licence and font files, at the size the catalogue lists.
    struct NerdFixture;

    impl Fetch for NerdFixture {
        fn get(&self, url: &str, _cap: usize) -> Result<Vec<u8>, FetchError> {
            let hack = gf::find("Hack Nerd Font").unwrap();
            let file = hack.license_file.iter().chain(&hack.files).find(|f| gf::nerd_url(&f.path) == url).ok_or(FetchError::Status(404))?;
            let mut body = if url.contains("LICENSE") { b"licence".to_vec() } else { vec![0, 1, 0, 0] };
            body.resize(file.size, b'x');
            Ok(body)
        }
    }

    /// The font picker is the desktop's, so its Preview button and its Nerd Fonts reach the phone.
    #[test]
    fn a_nerd_font_is_previewed_and_choosing_it_needs_no_second_download() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("data");
        let e = Engine::open(&data, &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
        let hack = gf::find("Hack Nerd Font").unwrap();
        gf::install(&gf::previews_root(&data), hack, &NerdFixture, &gf::InstallOptions { retry_delays: &[] }, &mut |_, _| {}, &mut || {}).unwrap();

        let (family, preview) = (json!({ "family": hack.family }), json!({ "family": hack.family, "preview": true }));
        let list = e.rpc("mobile.fonts.list", json!({})).unwrap();
        assert_eq!((&list["fonts"], &list["previews"]), (&json!([]), &json!(["Hack Nerd Font"])));
        assert_eq!(e.rpc("mobile.fonts.read", family.clone()).unwrap()["errorCode"], "E_FONT_MISSING", "a preview is not installed");
        assert_eq!(e.rpc("mobile.fonts.read", preview).unwrap()["faces"].as_array().unwrap().len(), 2);
        // A mail names a font, so nothing but Settings may ask for one: refused, the preview stays one.
        let refused = Err(RpcError::Invalid("E_FONT_ORIGIN".into()));
        assert_eq!(e.rpc("mobile.fonts.download", family), refused, "no origin");
        assert_eq!(e.rpc("mobile.fonts.download", json!({ "family": hack.family, "origin": "mail" })), refused);
        assert!(!data.join("fonts").exists(), "nothing was written");
        let choose = |preview: bool| json!({ "family": hack.family, "preview": preview, "origin": "settings" });
        assert_eq!(e.rpc("mobile.fonts.download", choose(true)).unwrap()["state"], "ready");
        assert_eq!(e.rpc("mobile.fonts.download", choose(false)).unwrap()["state"], "ready", "chosen: moved, not fetched");
        let list = e.rpc("mobile.fonts.list", json!({})).unwrap();
        assert_eq!((&list["fonts"][0]["family"], &list["previews"]), (&json!("Hack Nerd Font"), &json!([])));
    }
}
