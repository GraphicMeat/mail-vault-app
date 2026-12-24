//! `fonts.*`: Google Fonts and Nerd Fonts on demand, for the app's UI font and
//! signatures. Received mail draws in the ones already installed.
//!
//! - `fonts.download {family, origin}` answers at once (`ready`, `downloading`,
//!   or `failed` with an `errorCode` if it could not start) and runs it on a
//!   `font-download` thread of its own at background QoS, one per family;
//!   progress and the outcome arrive as `font-download` events. `origin` must
//!   be `settings` (`job::FromSettings`): a mail never downloads a font.
//! - `fonts.list` answers the families installed whole plus the ones
//!   downloading, so a window opened mid-download shows it.
//! - `fonts.read {family}` answers each face's bytes (base64) with its
//!   weight and unicode-range, for the webview's `FontFace`: no URL is ever
//!   handed to the page, so the CSP needs no font host.
//! - `fonts.remove {family}` deletes an installed family.
//! - `fonts.download` and `fonts.read` with `preview: true` work on a second
//!   root, `<app_dir>/font-previews/`: a font looked at, not installed. A
//!   preview is deleted a week later (`start_preview_purge`); choosing the font
//!   meanwhile moves it among the installed ones. Its events carry `preview`.
//! - `fonts.installed` answers the names of the families installed on this
//!   computer (`crate::installed_fonts`); the webview draws those by name.
//!
//! Only catalogue families, only `fonts.gstatic.com` files or the ones the
//! Nerd Fonts catalogue lists, never a redirect
//! (`mailvault_core::google_fonts`). The job is core's `google_fonts_job`,
//! shared with the phone engine. Files live under `<app_dir>/fonts/`, never on
//! the vault drive.

use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use mailvault_core::google_fonts::{self as gf, FontError};
use mailvault_core::google_fonts_job as job;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

/// The event every download reports on: `{family, preview, state, done?, total?, errorCode?}`.
pub(crate) const FONT_DOWNLOAD: &str = "font-download";
const PURGE_EVERY: Duration = Duration::from_secs(60 * 60);

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    if method == "fonts.installed" {
        return Some(match tokio::task::spawn_blocking(crate::installed_fonts::families).await {
            Ok(families) => RpcResponse::success(id, json!({ "families": families })),
            Err(_) => RpcResponse::error(id, ipc::INTERNAL_ERROR, "fonts.installed did not finish"),
        });
    }
    if !matches!(method, "fonts.list" | "fonts.download" | "fonts.read" | "fonts.remove") {
        return None;
    }
    let entry = params.get("family").and_then(Value::as_str).and_then(gf::find);
    if method != "fonts.list" && entry.is_none() {
        return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, FontError::Unknown.code()));
    }
    let preview = params.get("preview").and_then(Value::as_bool).unwrap_or(false);
    let asked = job::FromSettings::check(params.get("origin").and_then(Value::as_str));
    if method == "fonts.download" && asked.is_none() {
        return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, job::FromSettings::REFUSED));
    }
    // File work off the tokio workers.
    let (host, name) = (Host(Arc::clone(state)), method.to_string());
    let done = tokio::task::spawn_blocking(move || {
        let app = host.0.app_dir.clone();
        match (name.as_str(), entry, asked) {
            ("fonts.download", Some(entry), Some(asked)) => job::download(asked, &app, entry, preview, crate::mbox_upload_job::background_qos, host),
            ("fonts.read", Some(entry), _) => job::read(&app, entry, preview),
            ("fonts.remove", Some(entry), _) => job::remove(&app, entry),
            _ => job::list(&app),
        }
    });
    Some(match done.await {
        Ok(reply) => RpcResponse::success(id, reply),
        Err(_) => RpcResponse::error(id, ipc::INTERNAL_ERROR, format!("{method} did not finish")),
    })
}

struct Host(Arc<DaemonState>);

impl job::Host for Host {
    fn background_qos(&self) {
        crate::mbox_upload_job::background_qos();
    }
    fn between(&self) {
        crate::search_index::yield_to_foreground(&self.0.search_index);
    }
    fn online(&self) -> bool {
        self.0.net.is_online()
    }
    fn log(&self, line: &str) {
        tracing::warn!("{line}");
    }
    fn emit(&self, payload: Value) {
        self.0.events.emit(FONT_DOWNLOAD, payload);
    }
}

/// Deletes week-old previews at launch, then hourly: one directory listing on
/// a blocking thread, no lock.
pub(crate) fn start_preview_purge(state: &Arc<DaemonState>) {
    let previews = gf::previews_root(&state.app_dir);
    tokio::spawn(async move {
        let mut every = tokio::time::interval(PURGE_EVERY);
        loop {
            every.tick().await;
            let root = previews.clone();
            let gone = tokio::task::spawn_blocking(move || gf::purge_previews(&root, std::time::SystemTime::now())).await;
            if let Ok(n @ 1..) = gone {
                tracing::info!("[fonts] deleted {n} week-old font previews");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::handle_request_for_test;
    use base64::Engine;
    use mailvault_core::google_fonts::{CatalogueEntry, Fetch, FetchError};
    use mailvault_core::google_fonts_job::{MakeFetch, NetFetch};
    use std::path::PathBuf;
    use std::sync::{mpsc, Mutex};

    fn start(state: &Arc<DaemonState>, entry: &'static CatalogueEntry, preview: bool, fetch: MakeFetch) -> Result<bool, String> {
        job::start(&state.app_dir, entry, preview, fetch, Host(Arc::clone(state)))
    }

    const CSS: &str = include_str!("../../../src-core/tests/fixtures/google_fonts_css2.css");
    const WOFF2: &[u8] = b"wOF2\0\x01\0\0fake font body";

    fn scratch(tag: &str) -> (PathBuf, Arc<DaemonState>) {
        let dir = std::env::temp_dir().join(format!("mv-fonts-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = DaemonState::for_test(dir.clone(), dir.clone(), true);
        (dir, state)
    }

    /// Serves the fixture stylesheet and a woff2 for every gstatic URL; each
    /// request first waits for `gate` when one is given.
    struct Fixture {
        gate: Option<Mutex<mpsc::Receiver<()>>>,
    }

    impl Fetch for Fixture {
        fn get(&self, url: &str, _cap: usize) -> Result<Vec<u8>, FetchError> {
            if let Some(gate) = &self.gate {
                let _ = gate.lock().unwrap().recv_timeout(Duration::from_secs(10));
            }
            if url.starts_with("https://fonts.googleapis.com/css2?family=Roboto") {
                Ok(CSS.as_bytes().to_vec())
            } else if url.starts_with("https://fonts.gstatic.com/") {
                Ok(WOFF2.to_vec())
            } else if let Some((i, f)) = nerd_file(url) {
                let mut body = if i == 0 { b"licence".to_vec() } else { vec![0, 1, 0, 0] };
                body.resize(f.size, b'x');
                Ok(body)
            } else {
                Err(FetchError::Status(404))
            }
        }
    }

    fn fixture(gate: Option<mpsc::Receiver<()>>) -> MakeFetch {
        Box::new(move || Ok(Box::new(Fixture { gate: gate.map(Mutex::new) }) as Box<dyn Fetch>))
    }

    async fn next_event(rx: &mut tokio::sync::broadcast::Receiver<Arc<str>>, state_name: &str) -> Value {
        loop {
            let line = tokio::time::timeout(Duration::from_secs(10), rx.recv()).await.expect("no font event").unwrap();
            let (name, payload) = mailvault_core::daemon_ipc::parse_event(&line).unwrap();
            if name == FONT_DOWNLOAD && payload["state"] == state_name {
                return payload;
            }
        }
    }

    fn hack() -> &'static CatalogueEntry {
        gf::find("Hack Nerd Font").unwrap()
    }

    /// Hack's licence (0) and font files by their address.
    fn nerd_file(url: &str) -> Option<(usize, &'static gf::SourceFile)> {
        hack().license_file.iter().chain(&hack().files).enumerate().find(|(_, f)| gf::nerd_url(&f.path) == url)
    }

    async fn call(state: &Arc<DaemonState>, method: &str, params: Value) -> Value {
        serde_json::to_value(handle_request_for_test(state, method, params).await).unwrap()["result"].clone()
    }

    #[tokio::test]
    async fn a_preview_is_not_installed_until_its_font_is_chosen_then_needs_no_download() {
        let (dir, state) = scratch("preview");
        let mut rx = state.events.subscribe();
        start(&state, hack(), true, fixture(None)).unwrap();
        let ready = next_event(&mut rx, "ready").await;
        assert_eq!((ready["family"].clone(), ready["preview"].clone()), (json!("Hack Nerd Font"), json!(true)));

        let family = json!({ "family": "Hack Nerd Font" });
        let previewed = json!({ "family": "Hack Nerd Font", "preview": true });
        let choose = |preview: bool| json!({ "family": "Hack Nerd Font", "preview": preview, "origin": "settings" });
        let list = call(&state, "fonts.list", json!({})).await;
        assert_eq!((list["fonts"].clone(), list["previews"].clone()), (json!([]), json!(["Hack Nerd Font"])));
        assert_eq!(call(&state, "fonts.read", family.clone()).await["errorCode"], json!("E_FONT_MISSING"));
        assert_eq!(call(&state, "fonts.read", previewed.clone()).await["faces"].as_array().unwrap().len(), 2);
        assert_eq!(call(&state, "fonts.download", choose(true)).await["state"], json!("ready"), "previewed once");

        assert_eq!(call(&state, "fonts.download", choose(false)).await["state"], json!("ready"), "chosen: moved, not fetched");
        let list = call(&state, "fonts.list", json!({})).await;
        assert_eq!((list["fonts"][0]["family"].clone(), list["previews"].clone()), (json!("Hack Nerd Font"), json!([])));
        assert_eq!(call(&state, "fonts.read", previewed).await["faces"].as_array().unwrap().len(), 2, "an installed font previews too");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A mail names a font, so nothing but Settings may ask for one. The font is here as a preview:
    /// a download that went through would install it with no network.
    #[tokio::test]
    async fn only_settings_can_download_a_font() {
        let (dir, state) = scratch("origin");
        let mut rx = state.events.subscribe();
        start(&state, hack(), true, fixture(None)).unwrap();
        next_event(&mut rx, "ready").await;
        for params in [json!({}), json!({ "origin": "mail" }), json!({ "origin": true }), json!({ "preview": true })] {
            let mut params = params;
            params["family"] = json!("Hack Nerd Font");
            let v = serde_json::to_value(handle_request_for_test(&state, "fonts.download", params.clone()).await).unwrap();
            assert_eq!(v["error"]["message"], json!("E_FONT_ORIGIN"), "{params}: {v}");
            assert!(!dir.join("fonts").exists(), "{params}: nothing was written");
        }
        let chosen = call(&state, "fonts.download", json!({ "family": "Hack Nerd Font", "origin": "settings" })).await;
        assert_eq!(chosen["state"], json!("ready"));
        assert_eq!(call(&state, "fonts.list", json!({})).await["fonts"][0]["family"], json!("Hack Nerd Font"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn roboto() -> &'static CatalogueEntry {
        gf::find("Roboto").unwrap()
    }

    #[tokio::test]
    async fn refuses_a_family_outside_the_catalogue() {
        let (dir, state) = scratch("unknown");
        for family in [json!("Comic Sans MS"), json!("../../etc"), json!(null)] {
            for method in ["fonts.download", "fonts.read", "fonts.remove"] {
                let resp = handle_request_for_test(&state, method, json!({ "family": family })).await;
                let v = serde_json::to_value(&resp).unwrap();
                assert_eq!(v["error"]["message"], json!("E_FONT_UNKNOWN"), "{method} {family}");
            }
        }
        assert!(!dir.join("fonts").exists(), "nothing was written");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn answers_the_families_installed_on_this_computer() {
        let (dir, state) = scratch("installed");
        let v = serde_json::to_value(handle_request_for_test(&state, "fonts.installed", json!({})).await).unwrap();
        let families = v["result"]["families"].as_array().unwrap_or_else(|| panic!("{v}"));
        assert!(families.iter().all(Value::is_string));
        assert!(!dir.join("fonts").exists(), "nothing was written");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn the_download_answers_before_its_network_work_finishes() {
        let (dir, state) = scratch("nonblocking");
        let mut rx = state.events.subscribe();
        let (release, gate) = mpsc::channel();
        let started = std::time::Instant::now();
        assert_eq!(start(&state, roboto(), false, fixture(Some(gate))), Ok(true));
        assert!(started.elapsed() < Duration::from_secs(1), "start waited on the download");

        // Running: listed as downloading, a second start joins it, remove refuses.
        let list = serde_json::to_value(handle_request_for_test(&state, "fonts.list", json!({})).await).unwrap();
        assert_eq!(list["result"]["downloading"], json!(["Roboto"]));
        assert_eq!(list["result"]["fonts"], json!([]));
        assert_eq!(start(&state, roboto(), false, fixture(None)), Ok(false));
        let removed = serde_json::to_value(handle_request_for_test(&state, "fonts.remove", json!({ "family": "Roboto" })).await).unwrap();
        assert_eq!(removed["result"]["errorCode"], json!("E_FONT_BUSY"));

        for _ in 0..3 {
            release.send(()).unwrap();
        }
        let done = next_event(&mut rx, "ready").await;
        assert_eq!(done["family"], json!("Roboto"));

        let list = serde_json::to_value(handle_request_for_test(&state, "fonts.list", json!({})).await).unwrap();
        assert_eq!(list["result"]["downloading"], json!([]));
        assert_eq!(list["result"]["fonts"][0]["family"], json!("Roboto"));
        let again = serde_json::to_value(handle_request_for_test(&state, "fonts.download", json!({ "family": "Roboto", "origin": "settings" })).await).unwrap();
        assert_eq!(again["result"]["state"], json!("ready"), "an installed family is not fetched again");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_failed_download_reports_its_code_and_leaves_nothing() {
        let (dir, state) = scratch("failed");
        let mut rx = state.events.subscribe();
        start(&state, gf::find("Lato").unwrap(), false, fixture(None)).unwrap();
        let failed = next_event(&mut rx, "failed").await;
        assert_eq!(failed["family"], json!("Lato"));
        assert_eq!(failed["errorCode"], json!("E_FONT_REFUSED"));
        assert!(!dir.join("fonts").join("lato").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn reads_the_faces_as_base64_with_their_ranges_then_removes_them() {
        let (dir, state) = scratch("read");
        let mut rx = state.events.subscribe();
        start(&state, roboto(), false, fixture(None)).unwrap();
        next_event(&mut rx, "ready").await;

        let read = serde_json::to_value(handle_request_for_test(&state, "fonts.read", json!({ "family": "Roboto" })).await).unwrap();
        let faces = read["result"]["faces"].as_array().unwrap();
        assert_eq!(faces.len(), 4);
        assert_eq!(faces[1]["weight"], json!(400));
        assert!(faces[1]["unicodeRange"].as_str().unwrap().starts_with("U+0000-00FF"));
        let bytes = base64::engine::general_purpose::STANDARD.decode(faces[0]["data"].as_str().unwrap()).unwrap();
        assert_eq!(bytes, WOFF2);

        let removed = serde_json::to_value(handle_request_for_test(&state, "fonts.remove", json!({ "family": "Roboto" })).await).unwrap();
        assert_eq!(removed["result"]["removed"], json!(true));
        let read = serde_json::to_value(handle_request_for_test(&state, "fonts.read", json!({ "family": "Roboto" })).await).unwrap();
        assert_eq!(read["result"]["errorCode"], json!("E_FONT_MISSING"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The real thing, by hand only (`--ignored`): the css2 answer for a
    /// current browser's User-Agent still parses to gstatic woff2 files.
    #[tokio::test]
    #[ignore = "reaches fonts.googleapis.com"]
    async fn downloads_a_real_family() {
        let (dir, state) = scratch("real");
        let mut rx = state.events.subscribe();
        for family in ["Lato", "Open Sans", "Lobster", "Hack Nerd Font", "Hasklug Nerd Font", "Lekton Nerd Font"] {
            start(&state, gf::find(family).unwrap(), false, Box::new(|| NetFetch::new(crate::mbox_upload_job::background_qos).map(|f| Box::new(f) as Box<dyn Fetch>))).unwrap();
            let outcome = loop {
                let line = tokio::time::timeout(Duration::from_secs(90), rx.recv()).await.expect("no outcome").unwrap();
                let (_, payload) = mailvault_core::daemon_ipc::parse_event(&line).unwrap();
                if payload["family"] == family && payload["state"] != "downloading" {
                    break payload;
                }
            };
            assert_eq!(outcome["state"], json!("ready"), "{family}: {outcome}");
            let manifest = gf::read_manifest(&gf::fonts_root(&dir), gf::find(family).unwrap()).unwrap();
            println!("{family}: {} faces, {} bytes: {:?}", manifest.files.len(), manifest.bytes, manifest.files.iter().map(|f| &f.file).collect::<Vec<_>>());
            assert!(manifest.files.iter().any(|f| ["latin", "all"].contains(&f.subset.as_str()) && f.weight == 400));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// By hand only (`--ignored --nocapture`): every catalogue family's css2
    /// request, as `install` makes it, answers with latin faces. Prints the
    /// families whose weight list css2 refused (they fall back to 400).
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "reaches fonts.googleapis.com once per catalogue family"]
    async fn every_catalogue_family_is_served() {
        let (failed, fell_back) = tokio::task::spawn_blocking(|| {
            let net = NetFetch::new(crate::mbox_upload_job::background_qos).unwrap();
            let (mut failed, mut fell_back) = (Vec::new(), Vec::new());
            for entry in gf::catalogue() {
                let weights = gf::download_weights(entry);
                let css = match net.get(&gf::css2_url(&entry.family, &weights), gf::MAX_CSS_BYTES) {
                    Err(FetchError::Status(400)) => {
                        fell_back.push(entry.family.clone());
                        net.get(&gf::css2_url(&entry.family, &[]), gf::MAX_CSS_BYTES).map(|css| (css, vec![400]))
                    }
                    other => other.map(|css| (css, weights)),
                };
                match css {
                    Ok((css, weights)) if !gf::parse_css(&String::from_utf8_lossy(&css), &weights).is_empty() => {}
                    Ok(_) => failed.push(format!("{}: no latin face", entry.family)),
                    Err(e) => failed.push(format!("{}: {e:?}", entry.family)),
                }
            }
            (failed, fell_back)
        })
        .await
        .unwrap();
        println!("fell back to 400: {fell_back:?}");
        println!("failed: {failed:?}");
        assert!(failed.is_empty(), "{failed:?}");
    }

    #[tokio::test]
    async fn leaves_every_other_method_to_the_next_router() {
        let (dir, state) = scratch("other");
        assert!(route(&state, "views.list", &json!({}), json!(1)).await.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
