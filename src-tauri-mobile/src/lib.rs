//! The mobile shell. It holds no logic: it opens the engine on Tauri's app data and cache dirs
//! with the platform secret store, forwards `daemon_rpc` to it off the webview thread, and writes
//! app log lines to the platform log. It also hands a cached attachment to the system previewer
//! or share sheet (`mobile_open_file` / `mobile_share_file`), runs the system file and photo
//! pickers for outgoing attachments (`mobile_pick_files`), opens and closes the system sign-in
//! sheet for an OAuth flow (`mobile_auth_open` / `mobile_auth_close`) and, through the `mv-native`
//! plugin's navigation hook, sends links tapped in a mail to the system browser. App Store and
//! Play subscriptions go through `store.rs` (`mobile_store_products` / `_purchase` / `_restore`). Background runs
//! and notification taps come in through `background.rs` (and `android.rs`), on the same engine.

#[cfg(target_os = "android")]
mod android;
mod background;
mod secrets;
mod store;

use mailvault_mobile_engine::{Engine, RpcError};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use tauri::{Emitter, Manager};
use tauri_plugin_mv_native::files::{self, PathError};
use tauri_plugin_mv_native::{pick, MvNative, NativeError, PickKind};

/// Longest a call waits for setup to open the engine. The engine is the process's one
/// (`background.rs`), or why it failed to open: the app starts either way, and every RPC then
/// answers `INTERNAL` with the reason. The page can load and call before setup has opened it (on
/// Android the webview loads while setup runs); such a call waits for it.
const ENGINE_WAIT: Duration = Duration::from_secs(60);
/// The longest an inline image's download may take before its frame request gets a 404.
const INLINE_PART_WAIT: Duration = Duration::from_secs(120);

/// The token of an `mvpart:` request path (`/<token>`): hex only, or nothing.
fn inline_token(path: &str) -> Option<String> {
    let t = path.trim_start_matches('/');
    (!t.is_empty() && t.len() <= 64 && t.bytes().all(|b| b.is_ascii_hexdigit())).then(|| t.to_string())
}

/// Same name and argument shape `daemonClient.js` sends on desktop. `daemon_mode` is the desktop
/// spawn policy and means nothing here. A call that can change whether the engine wants
/// background runs ([`changes_background`]) re-applies the OS's background refresh afterwards.
#[tauri::command]
async fn daemon_rpc(app: tauri::AppHandle, method: String, params: Value, daemon_mode: Option<Value>) -> Result<Value, RpcError> {
    let _ = daemon_mode;
    let schedule = changes_background(&method, &params);
    tauri::async_runtime::spawn_blocking(move || {
        let engine = background::wait_engine(ENGINE_WAIT).map_err(RpcError::Internal)?;
        let reply = engine.rpc(&method, params)?;
        if schedule {
            apply_background(&app, engine);
        }
        Ok(reply)
    })
    .await
    .map_err(|e| RpcError::Internal(e.to_string()))?
}

/// The RPCs after which `Engine::wants_background` may answer differently (plan Ruling 13):
/// notifications or background download turned on or off, an account added (by password, OAuth
/// or an import), a send held back for later, a scheduled message moved, sent
/// now or cancelled, an account (and its outbox) removed, a send that asks for a follow-up
/// reminder (its row is written once the send goes out; leaving the front re-applies too), a
/// reminder dismissed, a message snoozed.
fn changes_background(method: &str, params: &Value) -> bool {
    let set = |key: &str| params.get(key).is_some_and(|v| !v.is_null());
    match method {
        "mobile.settings.set" => params.get("notifications").is_some() || params.get("backgroundDownload").is_some(),
        "mobile.compose.send" => set("sendAtMs") || set("remindAfterDays"),
        "mobile.outbox.reschedule" | "mobile.outbox.retry" | "mobile.outbox.discard" | "mobile.accounts.remove" | "mobile.followup.dismiss" => true,
        // A sleeping message wants runs to wake it.
        "mobile.snooze.create" => true,
        // A first account gives a background download someone to dial.
        "mobile.accounts.add" | "mobile.oauth.finish" | "mobile.transfer.import" => true,
        _ => false,
    }
}

/// Turns the OS's background refresh on or off as `Engine::wants_background` answers now. On
/// its own thread, so no reply waits for the native call; one at a time, each reading the answer
/// when its turn comes, so the last change wins.
pub(crate) fn apply_background(app: &tauri::AppHandle, engine: &'static Engine) {
    static APPLYING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let app = app.clone();
    std::thread::spawn(move || {
        let _turn = APPLYING.lock().unwrap_or_else(|e| e.into_inner());
        schedule_background(&app, engine.wants_background());
    });
}

/// Turns the OS's periodic background run on (iOS `BGAppRefreshTask` requests, Android unique
/// periodic work `mv-refresh`, kept if already queued) or off. Logged on failure; call it off the
/// main thread.
fn schedule_background(app: &tauri::AppHandle, on: bool) {
    let Some(native) = app.try_state::<MvNative<tauri::Wry>>() else { return };
    if let Err(e) = native.set_background_refresh(on) {
        log_line(&format!("MV_MOBILE {}", json!({ "backgroundScheduleError": e.message })));
    }
}

/// The notification the user tapped last, if the page has not taken it yet: `{accountId, folder,
/// uid?}` or `null`. The page calls it on mount (a cold launch's tap came before it existed) and
/// on each `mobile.notification.open`; each tap is answered once.
#[tauri::command]
async fn mobile_notification_take() -> Option<background::Tap> {
    background::take_tap()
}

/// Asks the user to allow notifications (iOS; Android 13 and later) and answers `{granted}`. On an
/// older Android it only reports whether they are on. `prompt: false` only reads the current
/// answer, never asking (Settings checks it each time it shows). Rejects with `{code, message}`:
/// `INTERNAL`.
#[tauri::command]
async fn mobile_notifications_permission(app: tauri::AppHandle, prompt: Option<bool>) -> Result<Value, NativeError> {
    // Off the webview thread: the native call answers when the user has chosen.
    tauri::async_runtime::spawn_blocking(move || {
        let native = app
            .try_state::<MvNative<tauri::Wry>>()
            .ok_or_else(|| NativeError::new("INTERNAL", "the native plugin is not loaded"))?;
        native.request_notifications(prompt.unwrap_or(true)).map(|granted| json!({ "granted": granted }))
    })
    .await
    .map_err(|e| NativeError::new("INTERNAL", e.to_string()))?
}

/// The device's model identifier (`iPhone19,4` for the iPhone Duo), as `uname` names it; the
/// simulator's comes from `SIMULATOR_MODEL_IDENTIFIER`. Empty when unknown. The page tells the Duo
/// by it (src/mobile/duo.js), the screen size being only a guess.
#[tauri::command]
fn mobile_device_model() -> String {
    if let Ok(model) = std::env::var("SIMULATOR_MODEL_IDENTIFIER") {
        return model;
    }
    #[cfg(unix)]
    {
        // SAFETY: `uname` fills the zeroed struct; `machine` is NUL-terminated on success.
        let mut name: libc::utsname = unsafe { std::mem::zeroed() };
        if unsafe { libc::uname(&mut name) } == 0 {
            let machine = unsafe { std::ffi::CStr::from_ptr(name.machine.as_ptr()) };
            return machine.to_string_lossy().into_owned();
        }
    }
    String::new()
}

/// Open the OS settings page. Only the user can choose the default mail app.
#[tauri::command]
async fn mobile_default_mail_settings(app: tauri::AppHandle) -> Result<(), NativeError> {
    tauri::async_runtime::spawn_blocking(move || {
        let native = app
            .try_state::<MvNative<tauri::Wry>>()
            .ok_or_else(|| NativeError::new("INTERNAL", "the native plugin is not loaded"))?;
        native.open_default_mail_settings()
    })
    .await
    .map_err(|e| NativeError::new("INTERNAL", e.to_string()))?
}

/// Opens a web or mail link in the system browser or mail app: the desktop UI's links, which the
/// page opens itself instead of navigating. The same rule as a navigation (`links::decide`);
/// rejects with `INVALID` for anything it does not let out.
#[tauri::command]
async fn mobile_open_url(app: tauri::AppHandle, url: String) -> Result<(), NativeError> {
    use tauri_plugin_mv_native::links::{decide_str, AppOrigin, Nav};
    let Nav::External(target) = decide_str(&url, AppOrigin::current()) else {
        return Err(NativeError::new("INVALID", "not a link the system may open"));
    };
    tauri::async_runtime::spawn_blocking(move || {
        let native = app
            .try_state::<MvNative<tauri::Wry>>()
            .ok_or_else(|| NativeError::new("INTERNAL", "the native plugin is not loaded"))?;
        native.open_url(&target)
    })
    .await
    .map_err(|e| NativeError::new("INTERNAL", e.to_string()))?
}

/// Hold the URLs until the compose bridge has mounted, including cold starts.
/// The wake-up event never contains the message or its recipients.
#[derive(Default)]
struct PendingMailto(std::sync::Mutex<Vec<String>>);

static PENDING_MAILTO: PendingMailto = PendingMailto(std::sync::Mutex::new(Vec::new()));

impl PendingMailto {
    fn receive(&self, urls: &[tauri::Url]) -> bool {
        use tauri_plugin_mv_native::links::{decide, AppOrigin, Nav};
        let mut queue = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let before = queue.len();
        for url in urls {
            if queue.len() == 32 {
                break;
            }
            if url.scheme() != "mailto" || url.has_host() {
                continue;
            }
            if let Nav::External(checked) = decide(url, AppOrigin::current()) {
                queue.push(checked);
            }
        }
        queue.len() > before
    }

    fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }
}

#[tauri::command]
fn mobile_mailto_take() -> Vec<String> {
    PENDING_MAILTO.take()
}

/// `mailvault://activate?token=…` links (the sign-in mail's, the website's welcome page's), held like
/// the mail links until the page takes them. The page spends the token (`services/billingActivation.js`).
static PENDING_ACTIVATION: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

fn receive_activation(urls: &[tauri::Url]) -> bool {
    let mut queue = PENDING_ACTIVATION.lock().unwrap_or_else(|e| e.into_inner());
    let before = queue.len();
    let ours = urls.iter().filter(|u| u.scheme() == "mailvault" && u.host_str() == Some("activate"));
    queue.extend(ours.take(8usize.saturating_sub(before)).map(|u| u.to_string()));
    queue.len() > before
}

#[tauri::command]
fn mobile_activation_take() -> Vec<String> {
    std::mem::take(&mut *PENDING_ACTIVATION.lock().unwrap_or_else(|e| e.into_inner()))
}

/// Settings > Appearance > App icon (`appIcon`): switches the home screen icon to `icon`
/// (`purple` | `teal`); a no-op when it already is. The page calls it when the preference changes
/// and at launch, so an imported choice applies too. Rejects with `{code, message}`: `INVALID`,
/// `INTERNAL`.
#[tauri::command]
async fn mobile_app_icon(app: tauri::AppHandle, icon: String) -> Result<(), NativeError> {
    tauri::async_runtime::spawn_blocking(move || {
        let native = app
            .try_state::<MvNative<tauri::Wry>>()
            .ok_or_else(|| NativeError::new("INTERNAL", "the native plugin is not loaded"))?;
        native.set_app_icon(&icon)
    })
    .await
    .map_err(|e| NativeError::new("INTERNAL", e.to_string()))?
}

/// How long Android keeps a staged copy: its viewer or share target reads the file after
/// `startActivity` returns and nothing says when it is done, so copies go in a later sweep.
const STAGE_TTL: Duration = Duration::from_secs(60 * 60);

#[derive(Clone, Copy)]
enum HandOut {
    Open,
    Share,
}

/// Opens a cached attachment in the system previewer (QuickLook on iOS, `ACTION_VIEW` on
/// Android). `path` must be one `mobile.attachment.local` answered; `name` and `mime` come from
/// the attachment's metadata and are only used to name the copy the previewer sees. Rejects with
/// `{code, message}`: `GONE` (evicted: fetch again), `INVALID` (not a cache file), `NO_APP`,
/// `BUSY`, `INTERNAL`.
#[tauri::command]
async fn mobile_open_file(app: tauri::AppHandle, path: String, name: String, mime: String) -> Result<(), NativeError> {
    hand_out(app, path, name, mime, HandOut::Open).await
}

/// Offers a cached attachment to the system share sheet. Same arguments and errors as
/// `mobile_open_file`.
#[tauri::command]
async fn mobile_share_file(app: tauri::AppHandle, path: String, name: String, mime: String) -> Result<(), NativeError> {
    hand_out(app, path, name, mime, HandOut::Share).await
}

/// Checks the path is a finished file of `<cache>/att/` or of the offline attachments
/// (`<data>/offline/att/<account hash>/`), leases it while a named link or copy is
/// made under `<cache>/share/<fresh dir>/`, then hands that copy out. Off the webview thread: on
/// iOS the native call answers only when the previewer or sheet is dismissed.
async fn hand_out(app: tauri::AppHandle, path: String, name: String, mime: String, how: HandOut) -> Result<(), NativeError> {
    tauri::async_runtime::spawn_blocking(move || {
        let engine = background::wait_engine(ENGINE_WAIT).map_err(|reason| NativeError::new("INTERNAL", reason))?;
        let cache = app.path().app_cache_dir().map_err(|e| NativeError::new("INTERNAL", e.to_string()))?;
        let share = cache.join("share");
        // A cache file, else an offline one (`<data>/offline/att/<account hash>/<name>`), under
        // the root as the engine spells it (on Android a worker may have opened the engine with
        // the data directory Java gave it).
        let real = match files::validate_cache_file(Path::new(&path), &cache.join("att")) {
            Err(PathError::Invalid(why)) => match engine.offline_attachments_root() {
                Some(root) => files::validate_offline_file(Path::new(&path), &root).map_err(|e| match e {
                    PathError::Invalid(_) => PathError::Invalid(why),
                    gone => gone,
                }),
                None => Err(PathError::Invalid(why)),
            },
            other => other,
        }
        .map_err(|e| match e {
            PathError::Gone => NativeError::new("GONE", "the file is gone"),
            PathError::Invalid(why) => NativeError::new("INVALID", why),
        })?;
        files::sweep(&share, STAGE_TTL);
        // The engine's spelling of the path (its lease compares the directory literally). Held
        // only while the link or copy is made: after that the copy no longer needs the cache name.
        let lease = engine
            .rpc("mobile.attachment.lease", json!({ "path": path }))
            .map_err(|_| NativeError::new("GONE", "the file is gone"))?;
        let staged = files::stage(&real, &files::sanitize_filename(&name, &mime), &share);
        if let Some(id) = lease.get("leaseId").cloned() {
            let _ = engine.rpc("mobile.attachment.release", json!({ "leaseId": id }));
        }
        let staged = staged.map_err(|e| NativeError::new("INTERNAL", e.to_string()))?;
        let native = app.try_state::<MvNative<tauri::Wry>>().ok_or_else(|| {
            files::unstage(&staged, &share);
            NativeError::new("INTERNAL", "the native plugin is not loaded")
        })?;
        let result = match how {
            HandOut::Open => native.open_file(&staged, &mime),
            HandOut::Share => native.share_file(&staged, &mime),
        };
        // iOS answers when the previewer or sheet has closed, so the copy is done with. Android
        // answers at once and the other app reads later: the sweep takes it.
        if cfg!(not(target_os = "android")) || result.is_err() {
            files::unstage(&staged, &share);
        }
        result
    })
    .await
    .map_err(|e| NativeError::new("INTERNAL", e.to_string()))?
}

/// Where a running pick's copies land before they are named: `<cache>/pick/<fresh dir>/<index>`.
/// Emptied after each pick and at start (a pick killed with the app leaves its dir behind).
const PICK_SCRATCH: &str = "pick";
/// The startup sweep removes only pick scratch dirs at least this old.
const PICK_STALE_TTL: Duration = Duration::from_secs(60 * 60);

/// One pick at a time, on both platforms: the native side keeps one pending pick (Android one
/// scratch dir), so a second call while a picker is up answers `BUSY`. A pick pending longer than
/// [`PICK_STALE`] lost its native answer (Android drops it when the launching activity goes) and
/// is taken over by the next call; see [`pick::PickLock`].
static PICK_LOCK: pick::PickLock = pick::PickLock::new();
const PICK_STALE: Duration = Duration::from_secs(10 * 60);

/// Holds one generation of [`PICK_LOCK`]; dropping it (any return, error or panic) frees the lock
/// unless a newer pick has taken it over.
struct PickGuard(u64);

impl PickGuard {
    fn take() -> Option<PickGuard> {
        PICK_LOCK.take(std::time::Instant::now(), PICK_STALE).map(PickGuard)
    }

    fn still_held(&self) -> bool {
        PICK_LOCK.holds(self.0)
    }
}

impl Drop for PickGuard {
    fn drop(&mut self) {
        PICK_LOCK.release(self.0);
    }
}

/// Runs the system picker for outgoing attachments: `kind` is `files` (the document picker) or
/// `photos` (the photo picker; no photo library permission on either platform). Answers when the
/// picker closes, `[]` on cancel. Each pick is copied into `<cache>/out/<16 hex>/<sanitized name>`
/// and answered as `{handle, name, size, mime}` with `handle` = `out/<16 hex>/<name>`, relative to
/// the cache dir: the page never sees a path, and the engine checks the handle
/// (`resolve_outgoing`) before it reads one. A pick that could not be read in full is
/// `{name, error: "UNREADABLE"}`. Rejects with `{code, message}`: `INVALID` (unknown kind),
/// `BUSY` (a picker or another sheet is up), `NO_APP`, `INTERNAL`.
#[tauri::command]
async fn mobile_pick_files(app: tauri::AppHandle, kind: String) -> Result<Vec<Value>, NativeError> {
    let kind = match kind.as_str() {
        "files" => PickKind::Files,
        "photos" => PickKind::Photos,
        _ => return Err(NativeError::new("INVALID", "unknown picker")),
    };
    let guard = PickGuard::take().ok_or_else(|| NativeError::new("BUSY", "a picker is already open"))?;
    // Off the webview thread: the native call answers only when the picker closes.
    tauri::async_runtime::spawn_blocking(move || {
        let cache = app.path().app_cache_dir().map_err(|e| NativeError::new("INTERNAL", e.to_string()))?;
        let native = app
            .try_state::<MvNative<tauri::Wry>>()
            .ok_or_else(|| NativeError::new("INTERNAL", "the native plugin is not loaded"))?;
        let scratch = files::new_stage_dir(&cache.join(PICK_SCRATCH)).map_err(|e| NativeError::new("INTERNAL", e.to_string()))?;
        let picks = native.pick_files(kind, &scratch);
        // Taken over meanwhile (this pick was given up as lost): its answer is dropped.
        if !guard.still_held() {
            let _ = std::fs::remove_dir_all(&scratch);
            return Err(NativeError::new("BUSY", "the pick was given up"));
        }
        let reply = picks.map(|picks| {
            picks
                .into_iter()
                .map(|pick| {
                    let finished = pick
                        .file
                        .as_deref()
                        .filter(|_| pick.error.is_none())
                        .and_then(|file| files::finish_pick(&cache, &scratch, file, &pick.name, pick.mime.as_deref().unwrap_or("")).ok());
                    match finished {
                        Some(p) => json!({ "handle": p.handle, "name": p.name, "size": p.size, "mime": p.mime }),
                        None => json!({ "name": files::sanitize_filename(&pick.name, ""), "error": "UNREADABLE" }),
                    }
                })
                .collect()
        });
        let _ = std::fs::remove_dir_all(&scratch);
        reply
    })
    .await
    .map_err(|e| NativeError::new("INTERNAL", e.to_string()))?
}

/// One sign-in sheet at a time. A sheet whose native answer was lost (Android drops it when the
/// activity goes) is given up after [`AUTH_STALE`], just over the engine's 300 s `finish` wait:
/// by then its flow is over anyway.
static AUTH_LOCK: pick::PickLock = pick::PickLock::new();
const AUTH_STALE: Duration = Duration::from_secs(330);

/// Shows `url`, the provider sign-in page `mobile.oauth.begin` (or `.reauth`) answered, in the
/// system sign-in sheet (iOS `ASWebAuthenticationSession`, Android a Custom Tab). Only
/// `https://accounts.google.com/...` and `https://login.microsoftonline.com/...` open
/// (`links::auth_url_ok`). The provider redirects to the engine's loopback listener, never back
/// here: the page does not wait on this for the code, it waits on `mobile.oauth.finish`. Answers
/// when the sheet closes, `{cancelled: true}` when the user closed it, `{cancelled: false}` when
/// `mobile_auth_close` did. Rejects with `{code, message}`: `INVALID` (not a sign-in page),
/// `BUSY` (a sheet is already up), `NO_APP` (no browser), `INTERNAL`. The URL is never logged.
#[tauri::command]
async fn mobile_auth_open(app: tauri::AppHandle, url: String) -> Result<Value, NativeError> {
    if !tauri_plugin_mv_native::links::auth_url_ok(&url) {
        return Err(NativeError::new("INVALID", "not a sign-in page this app opens"));
    }
    let generation = AUTH_LOCK
        .take(std::time::Instant::now(), AUTH_STALE)
        .ok_or_else(|| NativeError::new("BUSY", "a sign-in sheet is already open"))?;
    // Off the webview thread: the native call answers only when the sheet closes.
    let answer = tauri::async_runtime::spawn_blocking(move || {
        let native = app
            .try_state::<MvNative<tauri::Wry>>()
            .ok_or_else(|| NativeError::new("INTERNAL", "the native plugin is not loaded"))?;
        native.open_auth(&url)
    })
    .await
    .map_err(|e| NativeError::new("INTERNAL", e.to_string()));
    AUTH_LOCK.release(generation);
    let reply = answer??;
    Ok(json!({ "cancelled": reply.cancelled }))
}

/// Closes the sign-in sheet of `url` (the page's flow), once `mobile.oauth.finish` has answered;
/// nothing when none is up, and idempotent. A close that overtakes its sheet's open (each call
/// runs on its own thread) cancels that open: the sheet never shows. Never waits for the sheet's
/// lock: it runs while `mobile_auth_open` is still waiting.
#[tauri::command]
async fn mobile_auth_close(app: tauri::AppHandle, url: Option<String>) -> Result<(), NativeError> {
    tauri::async_runtime::spawn_blocking(move || {
        let native = app
            .try_state::<MvNative<tauri::Wry>>()
            .ok_or_else(|| NativeError::new("INTERNAL", "the native plugin is not loaded"))?;
        native.close_auth(url.as_deref())
    })
    .await
    .map_err(|e| NativeError::new("INTERNAL", e.to_string()))?
}

/// Perf-gate builds log each cancelled navigation of the webview (scheme and verdict, never the
/// URL), so the on-device link check can see it.
#[cfg(feature = "perf-gate")]
const NAV_LOG: Option<tauri_plugin_mv_native::NavLog> = Some(|scheme, verdict| {
    log_line(&format!("MV_MOBILE {}", json!({ "nav": { "scheme": scheme, "verdict": verdict } })));
});
#[cfg(not(feature = "perf-gate"))]
const NAV_LOG: Option<tauri_plugin_mv_native::NavLog> = None;

/// One `MV_MOBILE <json>` line from the webview to the platform log (unified log on iOS, logcat
/// on Android), where `scripts/mobile-run.sh` reads it. The webview console reaches neither.
#[tauri::command]
fn mobile_log(line: String) {
    log_line(&line);
}

#[cfg(target_os = "android")]
pub(crate) fn log_line(line: &str) {
    use std::ffi::{c_char, c_int, CString};
    #[link(name = "log")]
    extern "C" {
        fn __android_log_write(prio: c_int, tag: *const c_char, text: *const c_char) -> c_int;
    }
    const ANDROID_LOG_INFO: c_int = 4;
    let text = CString::new(line.replace('\0', " ")).unwrap_or_default();
    // SAFETY: both pointers are NUL-terminated C strings that outlive the call.
    unsafe {
        __android_log_write(ANDROID_LOG_INFO, c"MailVault".as_ptr(), text.as_ptr());
    }
}

#[cfg(target_os = "ios")]
pub(crate) fn log_line(line: &str) {
    use std::ffi::{c_char, c_int, CString};
    extern "C" {
        fn syslog(priority: c_int, format: *const c_char, ...);
    }
    const LOG_NOTICE: c_int = 5;
    let text = CString::new(line.replace('\0', " ")).unwrap_or_default();
    // SAFETY: a "%s" format with one NUL-terminated argument that outlives the call.
    unsafe {
        syslog(LOG_NOTICE, c"%s".as_ptr(), text.as_ptr());
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(crate) fn log_line(line: &str) {
    println!("{line}");
}

/// Android: core's rustls verifier asks the platform trust store through JNI, so it needs the
/// JVM and the app context before the first handshake. tao stores both in ndk-context when the
/// activity starts. A failure is logged; TLS then fails per connection with the verifier's error.
#[cfg(target_os = "android")]
fn init_tls_verifier() {
    use jni::objects::JObject;
    let result = (|| -> Result<(), jni::errors::Error> {
        let ctx = ndk_context::android_context();
        // SAFETY: tao put a live JavaVM pointer and a global ref to the application context in
        // ndk-context; both outlive the process's use of them here. Neither wrapper frees them.
        let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }?;
        let mut env = vm.attach_current_thread()?;
        let context = unsafe { JObject::from_raw(ctx.context().cast()) };
        rustls_platform_verifier::android::init_with_env(&mut env, context)
    })();
    if let Err(e) = result {
        log_line(&format!("MV_MOBILE {}", serde_json::json!({ "tlsInitError": e.to_string() })));
    }
}

#[cfg(not(target_os = "android"))]
fn init_tls_verifier() {}

/// Perf gate builds only: 10k synthetic rows the first time the app opens (kept on later launches).
#[cfg(feature = "perf-gate")]
fn seed_for_perf_gate(engine: &Engine) {
    use mailvault_mobile_engine::seed;
    if let Err(e) = seed::ensure_seeded(engine, seed::PERF_ROWS) {
        log_line(&format!("MV_MOBILE {}", serde_json::json!({ "seedError": e.to_string() })));
    }
}

#[cfg(not(feature = "perf-gate"))]
fn seed_for_perf_gate(_: &Engine) {}

/// Once per install: re-saves every account's secret under the iOS access policy (see
/// `secrets.rs`), recorded by the `secrets.policy` setting. A failure is logged and the next
/// start tries again.
pub(crate) fn migrate_secrets(engine: &Engine, secrets: &secrets::KeyringSecrets) {
    const KEY: &str = "secrets.policy";
    const DONE: &str = "afu1";
    if secrets.error().is_some() || matches!(engine.setting(KEY), Ok(Some(v)) if v == DONE) {
        return;
    }
    let mut lost = Vec::new();
    let result = engine
        .account_ids()
        .map_err(|e| e.to_string())
        .and_then(|ids| secrets.migrate_access_policy(&ids, &mut lost))
        .and_then(|()| engine.set_setting(KEY, DONE).map_err(|e| e.to_string()));
    // A secret deleted for the move and refused twice is gone: the account must sign in again
    // ("Sign in again" for OAuth, "add it again" for a password) rather than fail opaquely.
    for id in &lost {
        engine.secret_lost(id);
    }
    if let Err(reason) = result {
        log_line(&format!("MV_MOBILE {}", json!({ "secretsPolicyError": reason, "lost": lost.len() })));
    }
}

/// Perf-gate builds only: plaintext IMAP and SMTP to a loopback mock server for the device checks
/// (core honours it for loopback addresses only). A shipping build never sets it.
pub(crate) fn perf_gate_env() {
    #[cfg(feature = "perf-gate")]
    {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    perf_gate_env();
    // iOS: the background task's handler and the notification tap delegate must exist before the
    // app finishes launching (a later register is refused, and a cold launch's tap is lost); setup
    // runs too late for both. `native/ios/Sources/Background.swift`.
    #[cfg(target_os = "ios")]
    {
        extern "C" {
            fn mv_ios_background_register();
        }
        // SAFETY: a Swift function with no arguments, exported with `@_cdecl`.
        unsafe { mv_ios_background_register() };
    }
    tauri::Builder::default()
        // On the builder, before any page loads: every navigation is decided from the start, and
        // if the native plugin below fails to load, links stay cancelled (nothing opens).
        .plugin(tauri_plugin_mv_native::nav_guard(NAV_LOG))
        // A mail's inline image that is not on the phone yet: the frame loads
        // `mvpart://localhost/<token>` (`http://mvpart.localhost/<token>` on Android) by itself,
        // each image on its own, and the engine downloads it then (`Engine::inline_part`).
        .register_asynchronous_uri_scheme_protocol("mvpart", |_ctx, request, responder| {
            let token = inline_token(request.uri().path());
            tauri::async_runtime::spawn_blocking(move || {
                let found = token.and_then(|t| {
                    let engine = background::wait_engine(ENGINE_WAIT).ok()?;
                    engine.inline_part(&t, INLINE_PART_WAIT)
                });
                let response = match found {
                    Some((mime, bytes)) => tauri::http::Response::builder()
                        .status(200)
                        .header("Content-Type", mime)
                        .header("Cache-Control", "private, max-age=31536000, immutable")
                        // The desktop reader reads the bytes too (preview/transport.js inlineParts).
                        .header("Access-Control-Allow-Origin", "*")
                        .body(bytes),
                    None => tauri::http::Response::builder().status(404).body(Vec::new()),
                };
                responder.respond(response.unwrap_or_else(|_| tauri::http::Response::new(Vec::new())));
            });
        })
        .setup(move |app| {
            init_tls_verifier();
            background::set_app(app.handle().clone());
            // On Android each path is a round trip to the UI thread, which is busy creating the
            // webview: ask once, and nothing else before the engine is open. The engine is the
            // process's one: a background run may have opened it already (then this is that one).
            let cache_dir = app.path().app_cache_dir();
            // The sink runs on the engine's sync thread inside its block_on: only hand the event
            // to Tauri and return, never call back into the engine (no nested block_on).
            let handle = app.handle().clone();
            let install = std::sync::Arc::new(move |engine: &Engine| {
                let handle = handle.clone();
                engine.set_event_sink(move |name, payload| {
                    let _ = handle.emit("mobile-event", serde_json::json!({ "name": name, "payload": payload }));
                });
            });
            let opened_here = std::cell::Cell::new(false);
            let engine = match (app.path().app_data_dir(), &cache_dir) {
                (Ok(data), Ok(cache)) => {
                    background::check_dirs(&data, cache);
                    #[cfg(all(feature = "perf-gate", target_os = "ios"))]
                    background::watch_device_check(cache.clone());
                    // The sink and the perf seed before the engine is published, as before the
                    // engine went process-wide: the page's first call must find the seeded rows,
                    // and no startup result may be emitted with no sink.
                    background::engine_with(&data, cache, |d, c| {
                        let engine = background::open_platform(d, c)?;
                        opened_here.set(true);
                        install(&engine);
                        seed_for_perf_gate(&engine);
                        Ok(engine)
                    })
                }
                (Err(e), _) => Err(format!("app data dir: {e}")),
                (_, Err(e)) => Err(format!("app cache dir: {e}")),
            };
            if let (Ok(engine), false) = (&engine, opened_here.get()) {
                // A background run opened it first: it has no sink yet.
                install(engine);
                seed_for_perf_gate(engine);
            }
            if let Err(reason) = &engine {
                log_line(&format!("MV_MOBILE {}", serde_json::json!({ "engineError": reason })));
                // The page's calls say why and open again (rate-limited); any later open, a
                // background run's too, gets the sink and the perf seed before it is published.
                let paths = app.handle().clone();
                let prepare = std::sync::Arc::clone(&install);
                background::engine_failed(
                    reason.clone(),
                    Some(background::Reopen {
                        open: Box::new(move || {
                            let data = paths.path().app_data_dir().map_err(|e| format!("app data dir: {e}"))?;
                            let cache = paths.path().app_cache_dir().map_err(|e| format!("app cache dir: {e}"))?;
                            Ok((data, cache))
                        }),
                        engine: Box::new(background::open_platform),
                        prepare: Box::new(move |engine| {
                            prepare(engine);
                            seed_for_perf_gate(engine);
                        }),
                    }),
                );
            }
            // Copies left by an earlier run: all of them on iOS (its previewer went with the app),
            // the stale ones on Android (another app may still be reading a fresh one).
            // A pick's scratch copies never outlive the pick; a scratch dir an hour old is one a
            // pick killed with the app left behind (a younger one may belong to a pick the page
            // started while this sweep was queued). `<cache>/out/` is left alone: drafts and the
            // outbox hold its handles.
            if let Ok(cache) = cache_dir {
                let ttl = if cfg!(target_os = "android") { STAGE_TTL } else { Duration::ZERO };
                std::thread::spawn(move || {
                    files::sweep(&cache.join("share"), ttl);
                    files::sweep(&cache.join(PICK_SCRATCH), PICK_STALE_TTL);
                });
            }
            // The camera for "Import from computer"; registered here like the native plugin, so on
            // Android it never holds up the engine. Without it the import says the camera failed.
            #[cfg(mobile)]
            if let Err(e) = app.handle().plugin(tauri_plugin_barcode_scanner::init()) {
                log_line(&format!("MV_MOBILE {}", json!({ "scannerPluginError": e.to_string() })));
            }
            // Haptic feedback (src/mobile/haptics.js); a missing plugin only silences the taps.
            #[cfg(mobile)]
            if let Err(e) = app.handle().plugin(tauri_plugin_haptics::init()) {
                log_line(&format!("MV_MOBILE {}", json!({ "hapticsPluginError": e.to_string() })));
            }
            // The native plugin, after the engine is open: on Android registering it waits until the
            // webview exists, and the page's first calls wait for the engine meanwhile. Without it attachments cannot open and links stay cancelled (the guard above denies
            // them all the same); the rest of the app works.
            if let Err(e) = app.handle().plugin(tauri_plugin_mv_native::init()) {
                log_line(&format!("MV_MOBILE {}", json!({ "nativePluginError": e.to_string() })));
            } else if let Ok(engine) = engine {
                // The OS's background refresh follows what the engine wants from the start (a fresh
                // install or an update has nothing scheduled). Off the main thread: the native
                // call waits for it.
                apply_background(app.handle(), engine);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            daemon_rpc,
            mobile_log,
            mobile_open_file,
            mobile_share_file,
            mobile_pick_files,
            mobile_auth_open,
            mobile_auth_close,
            mobile_notification_take,
            mobile_notifications_permission,
            mobile_app_icon,
            mobile_default_mail_settings,
            mobile_open_url,
            mobile_mailto_take,
            mobile_activation_take,
            mobile_device_model,
            store::mobile_store_products,
            store::mobile_store_purchase,
            store::mobile_store_restore
        ])
        .build(tauri::generate_context!())
        .expect("error while running the MailVault mobile shell")
        .run(move |app, event| on_run_event(app, &event));
}

/// The OS's suspend and resume (Android `onPause`/`onResume`, iOS resign/enter foreground) reach
/// the engine's live listener directly, as `mobile.app.state`: a backstop for a WebView that never
/// reports `visibilitychange: hidden`. A resume names no account: the engine resumes the one it
/// last listened on, and replaces its connection, which may have died while the app was away.
fn on_run_event(app: &tauri::AppHandle, event: &tauri::RunEvent) {
    #[cfg(mobile)]
    {
        if let tauri::RunEvent::Opened { urls } = event {
            background::receive_links(urls);
            return;
        }
        let mut params = match event {
            tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Suspended, .. } => json!({ "foreground": false }),
            tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Resumed, .. } => json!({ "foreground": true, "resumed": true }),
            _ => return,
        };
        // Numbered here, on the event loop, in the OS's order: each goes out on its own thread,
        // and the engine ignores one older than the newest it applied (a Control Center pull is a
        // suspend and a resume a moment apart). iOS's leave-front run numbers its leave from the
        // same counter.
        params["seq"] = json!(background::next_lifecycle_seq());
        // Not before the engine is open, and never on the UI thread.
        let Some(engine) = background::opened() else { return };
        // Leaving the front: the outbox may have sent the last scheduled message meanwhile, so
        // the OS's background refresh follows what the engine wants now.
        if matches!(event, tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Suspended, .. }) {
            apply_background(app, engine);
        }
        std::thread::spawn(move || {
            let _ = engine.rpc("mobile.app.state", params);
        });
    }
    #[cfg(not(mobile))]
    let _ = (app, event);
}

#[cfg(test)]
mod tests {
    use super::changes_background;

    #[test]
    fn mailto_delivers_checked_links_once_in_order() {
        let pending = super::PendingMailto::default();
        let url = |text| tauri::Url::parse(text).unwrap();
        assert!(!pending.receive(&[
            url("https://example.test"),
            url("mailto://example.test/a"),
            url("mailto:a@b.test?attach=/private/file"),
            url("mailto:a@b.test?subject=Hi%0D%0ABcc:x@y.test"),
        ]));
        assert!(pending.receive(&[url("mailto:a+b@c.test?SUBJECT=Hi"), url("mailto:d@e.test")]));
        assert_eq!(pending.take(), ["mailto:a%2Bb@c.test?subject=Hi", "mailto:d@e.test"]);
        assert!(pending.take().is_empty());
    }

    #[test]
    fn a_sign_in_link_waits_for_the_page_and_goes_once() {
        let url = |text| tauri::Url::parse(text).unwrap();
        assert!(!super::receive_activation(&[url("mailto:a@b.test"), url("mailvault://settings"), url("https://example.test/activate?token=x")]));
        assert!(super::receive_activation(&[url("MailVault://activate?token=abc")]));
        assert_eq!(super::mobile_activation_take(), ["mailvault://activate?token=abc"]);
        assert!(super::mobile_activation_take().is_empty());
    }

    use serde_json::json;

    /// Plan Ruling 13: the calls that can change `wants_background`, and no others (a native call
    /// on every list read would be waste).
    #[test]
    fn background_is_re_applied_after_the_calls_that_change_it() {
        for (method, params) in [
            ("mobile.settings.set", json!({ "notifications": "off" })),
            ("mobile.compose.send", json!({ "accountId": "a", "sendAtMs": 1 })),
            ("mobile.outbox.reschedule", json!({ "id": "o", "sendAtMs": 1 })),
            ("mobile.outbox.retry", json!({ "id": "o" })),
            ("mobile.outbox.discard", json!({ "id": "o" })),
            ("mobile.accounts.remove", json!({ "accountId": "a" })),
            ("mobile.compose.send", json!({ "accountId": "a", "remindAfterDays": 3 })),
            ("mobile.followup.dismiss", json!({ "id": "fu_1" })),
            ("mobile.settings.set", json!({ "backgroundDownload": false })),
            ("mobile.accounts.add", json!({ "email": "a@example.test" })),
            ("mobile.oauth.finish", json!({ "flowId": "f" })),
            ("mobile.transfer.import", json!({})),
            ("mobile.snooze.create", json!({ "accountId": "a", "folder": "INBOX", "uids": [1], "wakeAt": 1 })),
        ] {
            assert!(changes_background(method, &params), "{method} {params}");
        }
        for (method, params) in [
            ("mobile.settings.set", json!({ "notificationPreview": false })),
            ("mobile.compose.send", json!({ "accountId": "a" })),
            ("mobile.compose.send", json!({ "accountId": "a", "sendAtMs": null })),
            ("mobile.compose.send", json!({ "accountId": "a", "remindAfterDays": null })),
            ("mobile.followup.list", json!({})),
            ("mobile.followup.seen", json!({ "id": "fu_1" })),
            ("mobile.outbox.list", json!({})),
            ("mobile.messages.page", json!({})),
        ] {
            assert!(!changes_background(method, &params), "{method} {params}");
        }
    }
}
