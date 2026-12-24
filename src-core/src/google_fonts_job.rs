//! A downloadable font family (Google Fonts or Nerd Fonts) as a job: the reply shapes and the
//! download thread `fonts.*` (daemon) and `mobile.fonts.*` (phone engine) share. What is fetched and
//! how it is kept: [`crate::google_fonts`]. `app` is the folder holding `fonts/` and, for a font
//! looked at and not chosen, `font-previews/`.

use crate::google_fonts::{self as gf, CatalogueEntry, Fetch, FetchError, FontError, InstallOptions};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// Without a byte from the server; a slow link may take longer over a whole file.
const TIMEOUT: Duration = Duration::from_secs(20);
const WHOLE_FILE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// css2 picks the file format by User-Agent: a current browser's gets woff2.
const USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/// The families installed whole and the ones previewed, plus those downloading as either.
pub fn list(app: &Path) -> Value {
    let (root, previews) = (gf::fonts_root(app), gf::previews_root(app));
    // Asked before the manifests are read, and never both: a family that finishes in between is installed.
    let (mut running, mut previewing) = (downloading(&root), downloading(&previews));
    let (fonts, previewed) = (gf::list(&root), gf::list(&previews));
    running.retain(|family| !fonts.iter().any(|m| &m.family == family));
    previewing.retain(|family| !previewed.iter().any(|m| &m.family == family));
    json!({
        "fonts": fonts,
        "downloading": running,
        "previews": previewed.into_iter().map(|m| m.family).collect::<Vec<_>>(),
        "previewing": previewing,
    })
}

/// Each face's bytes (base64) with its weight and unicode-range, for the webview's `FontFace`.
/// `preview`: a previewed family answers too, not only an installed one.
pub fn read(app: &Path, entry: &CatalogueEntry, preview: bool) -> Value {
    let files = gf::read_files(&gf::fonts_root(app), entry)
        .or_else(|| preview.then(|| gf::read_files(&gf::previews_root(app), entry)).flatten());
    match files {
        Some(files) => faces(entry, files),
        None => json!({ "family": entry.family, "faces": [], "errorCode": "E_FONT_MISSING" }),
    }
}

/// Deletes an installed family; refused while it downloads.
pub fn remove(app: &Path, entry: &CatalogueEntry) -> Value {
    let root = gf::fonts_root(app);
    if lock().contains_key(&gf::family_dir(&root, entry)) {
        return json!({ "removed": false, "errorCode": "E_FONT_BUSY" });
    }
    match gf::remove(&root, entry) {
        Ok(removed) => json!({ "removed": removed }),
        Err(e) => json!({ "removed": false, "errorCode": "E_FONT_DISK", "error": e.to_string() }),
    }
}

/// What the host gives a download: its thread's QoS, the pause before each file, whether it is
/// online, its log, and where the frames go (`{family, preview, state, done?, total?, bytes?, errorCode?}`).
pub trait Host: Send + 'static {
    fn background_qos(&self);
    fn between(&self) {}
    fn online(&self) -> bool {
        true
    }
    fn log(&self, line: &str);
    fn emit(&self, payload: Value);
}

pub type MakeFetch = Box<dyn FnOnce() -> Result<Box<dyn Fetch>, String> + Send>;

/// Proof that a download was asked for in Settings. A mail names the font it is written in, so a
/// download for one would let its sender cause a request and files by being read: [`download`]
/// takes nothing without this.
pub struct FromSettings(());

impl FromSettings {
    /// What a host answers when [`check`](Self::check) refuses.
    pub const REFUSED: &'static str = "E_FONT_ORIGIN";

    /// `origin`: the call's own field, which only the font controls in Settings send.
    pub fn check(origin: Option<&str>) -> Option<Self> {
        (origin == Some("settings")).then_some(FromSettings(()))
    }
}

/// Answers at once: `ready`, `downloading`, or `failed` when the download could not start.
/// No offline refusal up front: the user asked for this, and a gate still closed after a blip
/// must not stop it. A failure says offline only if the host agrees then (`outcome_code`).
/// A font chosen after its preview is moved among the installed ones, not fetched again.
pub fn download(_asked: FromSettings, app: &Path, entry: &'static CatalogueEntry, preview: bool, qos: fn(), host: impl Host) -> Value {
    let (root, previews) = (gf::fonts_root(app), gf::previews_root(app));
    let here = gf::read_manifest(&root, entry).is_some()
        || if preview { gf::read_manifest(&previews, entry).is_some() } else { gf::promote(&previews, &root, entry).is_some() };
    if here {
        return json!({ "family": entry.family, "state": "ready" });
    }
    let fetch: MakeFetch = Box::new(move || NetFetch::new(qos).map(|f| Box::new(f) as Box<dyn Fetch>));
    match start(app, entry, preview, fetch, host) {
        Ok(_) => json!({ "family": entry.family, "state": "downloading" }),
        Err(_) => json!({ "family": entry.family, "state": "failed", "errorCode": "E_FONT_NETWORK" }),
    }
}

/// Starts the family's download thread, unless one is already running for
/// it (`Ok(false)`). Never waits on the download.
pub fn start(
    app: &Path,
    entry: &'static CatalogueEntry,
    preview: bool,
    make_fetch: MakeFetch,
    host: impl Host,
) -> Result<bool, String> {
    let root = if preview { gf::previews_root(app) } else { gf::fonts_root(app) };
    let Some(guard) = InFlight::claim(&root, entry) else { return Ok(false) };
    std::thread::Builder::new()
        .name("font-download".into())
        .spawn(move || {
            host.background_qos();
            let family = entry.family.as_str();
            let emit = |mut payload: Value| {
                payload["preview"] = json!(preview);
                host.emit(payload);
            };
            let result = make_fetch().map_err(FontError::Network).and_then(|fetch| {
                gf::install(
                    &root,
                    entry,
                    &*fetch,
                    &InstallOptions { retry_delays: &gf::RETRY_DELAYS },
                    &mut |done, total| emit(json!({ "family": family, "state": "downloading", "done": done, "total": total })),
                    &mut || host.between(),
                )
            });
            // Out of the in-flight set before the app hears the outcome, so
            // its `fonts.list` right after agrees with the event.
            drop(guard);
            match result {
                Ok(manifest) => emit(json!({ "family": family, "state": "ready", "bytes": manifest.bytes })),
                Err(e) => {
                    host.log(&format!("[fonts] {family}: {e}"));
                    emit(json!({ "family": family, "state": "failed", "errorCode": outcome_code(&e, host.online()) }));
                }
            }
        })
        .map(|_| true)
        .map_err(|e| e.to_string())
}

/// The code a failed download reports: a network failure while the host is
/// offline is worded as offline, anything else as what it was.
fn outcome_code(e: &FontError, online: bool) -> &'static str {
    match e {
        FontError::Network(_) if !online => "E_FONT_OFFLINE",
        other => other.code(),
    }
}

fn faces(entry: &CatalogueEntry, files: Vec<(gf::ManifestFile, Vec<u8>)>) -> Value {
    let faces: Vec<Value> = files
        .into_iter()
        .map(|(f, bytes)| {
            json!({
                "weight": f.weight,
                "style": f.style,
                "subset": f.subset,
                "unicodeRange": f.unicode_range,
                "data": base64::engine::general_purpose::STANDARD.encode(bytes),
            })
        })
        .collect();
    json!({ "family": entry.family, "category": entry.category, "faces": faces })
}

/// Family directories with a download running, and the family's name.
fn in_flight() -> &'static Mutex<HashMap<PathBuf, String>> {
    static SET: OnceLock<Mutex<HashMap<PathBuf, String>>> = OnceLock::new();
    SET.get_or_init(Default::default)
}

fn lock() -> std::sync::MutexGuard<'static, HashMap<PathBuf, String>> {
    in_flight().lock().unwrap_or_else(|e| e.into_inner())
}

fn downloading(root: &Path) -> Vec<String> {
    let mut out: Vec<String> = lock().iter().filter(|(dir, _)| dir.parent() == Some(root)).map(|(_, f)| f.clone()).collect();
    out.sort();
    out
}

/// A family's place in the in-flight set, given up on drop (a panic too).
struct InFlight(PathBuf);

impl InFlight {
    fn claim(root: &Path, entry: &CatalogueEntry) -> Option<Self> {
        let dir = gf::family_dir(root, entry);
        let mut set = lock();
        if set.contains_key(&dir) {
            return None;
        }
        set.insert(dir.clone(), entry.family.clone());
        Some(InFlight(dir))
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        lock().remove(&self.0);
    }
}

/// The real network: one current-thread runtime on the download's own
/// thread, no redirects followed, the body capped while it streams in.
pub struct NetFetch {
    rt: tokio::runtime::Runtime,
    client: crate::net_activity::Tracked,
}

impl NetFetch {
    pub fn new(qos: fn()) -> Result<Self, String> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .on_thread_start(qos)
            .build()
            .map_err(|e| e.to_string())?;
        let client = crate::net_activity::http_client_with(
            gf::PURPOSE,
            reqwest::Client::builder()
                .connect_timeout(TIMEOUT)
                .read_timeout(TIMEOUT)
                .timeout(WHOLE_FILE_TIMEOUT)
                .user_agent(USER_AGENT)
                .redirect(reqwest::redirect::Policy::none()),
        );
        Ok(NetFetch { rt, client })
    }
}

impl Fetch for NetFetch {
    fn get(&self, url: &str, cap: usize) -> Result<Vec<u8>, FetchError> {
        self.rt.block_on(async {
            let transient = |e: reqwest::Error| FetchError::Transient(e.to_string());
            let mut response = self.client.send(self.client.get(url)).await.map_err(transient)?;
            let status = response.status().as_u16();
            if status != 200 {
                return Err(FetchError::Status(status));
            }
            if response.content_length().is_some_and(|n| n as usize > cap) {
                return Err(FetchError::TooLarge);
            }
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(transient)? {
                if body.len() + chunk.len() > cap {
                    return Err(FetchError::TooLarge);
                }
                body.extend_from_slice(&chunk);
            }
            Ok(body)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_network_failure_reads_as_offline_only_while_the_gate_says_so() {
        assert_eq!(outcome_code(&FontError::Network("dns error".into()), false), "E_FONT_OFFLINE");
        assert_eq!(outcome_code(&FontError::Network("dns error".into()), true), "E_FONT_NETWORK");
        assert_eq!(outcome_code(&FontError::Refused(404), false), "E_FONT_REFUSED");
        assert_eq!(outcome_code(&FontError::Invalid("html".into()), false), "E_FONT_INVALID");
    }
}
