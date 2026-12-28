//! Premium from the Mac App Store. The purchase runs in Swift, the file the phone uses
//! (`src-tauri-mobile/native/ios/Sources/Store.swift`, StoreKit 2, built with
//! `macos/StoreBridge.swift` by `build.rs` for `feature = "appstore"`); the billing check and the
//! kept answer are the daemon's (`premium.*`). This module is the way between the two, under the
//! phone shell's command names, so the page has one store (`src/services/storeBilling.js`).
//!
//! - `mobile_store_products`, `mobile_store_purchase`, `mobile_store_restore`: as on the phone
//!   (`src-tauri-mobile/src/store.rs`); the page never sees a receipt.
//! - `store_premium_refresh`: every subscription the App Store account holds now goes to the daemon;
//!   answers the status, and tells the daemon when the account holds none.
//! - A change that comes by itself (a renewal, an approved purchase) reaches the page as
//!   `store-premium-changed` with the status.
//!
//! Any other build sells through the website and answers `UNSUPPORTED`.

use serde::Serialize;
use serde_json::Value;

/// `{code, message}`, the phone shell's error shape.
#[derive(Debug, Serialize)]
pub struct StoreError {
    code: &'static str,
    message: String,
}

impl StoreError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

type Reply = Result<Value, StoreError>;

#[tauri::command]
pub async fn mobile_store_products() -> Reply {
    imp::products().await
}

#[tauri::command]
pub async fn mobile_store_purchase(product_id: String) -> Reply {
    imp::purchase(product_id).await
}

#[tauri::command]
pub async fn mobile_store_restore() -> Reply {
    imp::restore().await
}

#[tauri::command]
pub async fn store_premium_refresh() -> Reply {
    imp::refresh().await
}

pub use imp::start;

/// What the account's subscriptions, each just checked, say together: `Some(true)` one is on,
/// `Some(false)` the server answered for all and none is, `None` when one got no answer.
#[cfg_attr(not(all(target_os = "macos", feature = "appstore")), allow(dead_code))]
fn verdict(items: &[Value]) -> Option<bool> {
    let on = |i: &Value| i["verify"]["premium"]["premium"] == true;
    if items.iter().any(on) {
        return Some(true);
    }
    items.iter().all(|i| i["verify"]["answered"] == true).then_some(false)
}

#[cfg(all(target_os = "macos", feature = "appstore"))]
#[path = "../../src-tauri-mobile/native/src/store.rs"]
#[allow(dead_code)]
mod wire;

#[cfg(all(target_os = "macos", feature = "appstore"))]
mod imp {
    use super::{verdict, wire, Reply, StoreError};
    use serde_json::{json, Value};
    use std::ffi::{c_char, c_void, CStr, CString};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;
    use std::time::Duration;
    use tauri::Emitter;

    /// The billing server answers in 15 s; the daemon may have to start first.
    const DAEMON_WAIT: Duration = Duration::from_secs(60);

    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    /// One purchase sheet or Restore at a time.
    static BUSY: AtomicBool = AtomicBool::new(false);

    type Done = extern "C" fn(*mut c_void, *const c_char);
    extern "C" {
        fn mv_mac_store_start();
        fn mv_mac_store_call(what: *const c_char, product: *const c_char, context: *mut c_void, done: Done);
    }

    extern "C" fn done(context: *mut c_void, json: *const c_char) {
        // SAFETY: Swift calls this once, with the sender `call` leaked for it.
        let tx = unsafe { Box::from_raw(context.cast::<tokio::sync::oneshot::Sender<String>>()) };
        // SAFETY: a NUL-terminated string that outlives this call.
        let text = unsafe { CStr::from_ptr(json) }.to_string_lossy().into_owned();
        let _ = tx.send(text);
    }

    /// One StoreKit call; its answer is `{ok}` or `{code, message}`.
    async fn call(what: &str, product: &str) -> Reply {
        let (tx, rx) = tokio::sync::oneshot::channel::<String>();
        let c = |s: &str| CString::new(s).map_err(|_| StoreError::new("INVALID", "bad arguments"));
        let (what, product) = (c(what)?, c(product)?);
        // SAFETY: Swift copies both strings before it returns and answers `done` exactly once.
        unsafe { mv_mac_store_call(what.as_ptr(), product.as_ptr(), Box::into_raw(Box::new(tx)).cast(), done) };
        let text = rx.await.map_err(|_| StoreError::new("INTERNAL", "the store did not answer"))?;
        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if let Some(ok) = v.get("ok") {
            return Ok(ok.clone());
        }
        let code = ["UNAVAILABLE", "NOT_FOUND", "INVALID", "NETWORK"].into_iter().find(|c| v["code"] == *c).unwrap_or("INTERNAL");
        Err(StoreError::new(code, v["message"].as_str().unwrap_or("the App Store is not available")))
    }

    async fn exclusive(what: &str, product: &str) -> Reply {
        if BUSY.swap(true, Ordering::SeqCst) {
            return Err(StoreError::new("BUSY", "a purchase is already running"));
        }
        let answer = call(what, product).await;
        BUSY.store(false, Ordering::SeqCst);
        answer
    }

    /// The daemon's answer, or the code of its refusal (`NETWORK` when it cannot be reached: the
    /// transaction stays unfinished and comes again).
    fn daemon(method: &str, params: Value) -> Result<Value, String> {
        let app = APP.get().ok_or("INTERNAL")?;
        crate::daemon_call_blocking(app, method, params, DAEMON_WAIT)
    }

    pub async fn products() -> Reply {
        Ok(Value::Array(wire::products(&call("products", "").await?)))
    }

    pub async fn purchase(id: String) -> Reply {
        if !wire::product_ok(&id) {
            return Err(StoreError::new("INVALID", "not a MailVault product"));
        }
        let raw = exclusive("purchase", &id).await?;
        wire::purchase_reply(&raw, &id).ok_or_else(|| StoreError::new("INTERNAL", "the store's answer does not read"))
    }

    pub async fn restore() -> Reply {
        Ok(Value::Array(wire::restore_reply(&exclusive("restore", "").await?)))
    }

    pub async fn refresh() -> Reply {
        let raw = call("entitlements", "").await?;
        let items = raw["items"].as_array().cloned().unwrap_or_default();
        let method = if verdict(&items) == Some(false) { "premium.none" } else { "premium.status" };
        tauri::async_runtime::spawn_blocking(move || daemon(method, json!({})))
            .await
            .map_err(|e| StoreError::new("INTERNAL", e.to_string()))?
            .map_err(|_| StoreError::new("INTERNAL", "the helper did not answer"))
    }

    /// Listens for transactions that come by themselves, for the app's whole run.
    pub fn start(app: &tauri::AppHandle) {
        if APP.set(app.clone()).is_ok() {
            // SAFETY: starts two Swift tasks and returns.
            unsafe { mv_mac_store_start() };
        }
    }

    fn c_string(s: String) -> *mut c_char {
        CString::new(s).unwrap_or_default().into_raw()
    }

    /// Store.swift: one transaction to the daemon. Answers `{answered, premium | code}`; the
    /// transaction is finished only when `answered`. Blocks: Swift calls it off the main thread.
    ///
    /// # Safety
    /// `json` is null or a NUL-terminated string that outlives the call.
    #[no_mangle]
    pub unsafe extern "C" fn mv_store_verify(json: *const c_char) -> *mut c_char {
        let mut params: Value = if json.is_null() {
            Value::Null
        } else {
            // SAFETY: the caller's promise above.
            serde_json::from_str(&unsafe { CStr::from_ptr(json) }.to_string_lossy()).unwrap_or(Value::Null)
        };
        if let Some(p) = params.as_object_mut() {
            p.remove("platform");
            p.remove("productId");
        }
        let reply = match daemon("premium.verify", params) {
            Ok(status) => {
                if status["premium"] == true {
                    if let Some(app) = APP.get() {
                        let _ = app.emit("store-premium-changed", &status);
                    }
                }
                json!({ "answered": true, "premium": status })
            }
            Err(e) => {
                let code = ["REFUSED", "INSTALL_LIMIT", "RATE_LIMITED", "INVALID", "INTERNAL"].into_iter().find(|c| e == *c).unwrap_or("NETWORK");
                tracing::warn!("[store] a transaction was not taken: {code}");
                json!({ "answered": wire::answered(Err(code)), "code": code })
            }
        };
        c_string(reply.to_string())
    }

    /// Store.swift, on a tap on Buy: the `appAccountToken`, `""` when the server gives none now.
    #[no_mangle]
    pub extern "C" fn mv_store_account_token() -> *mut c_char {
        let id = daemon("premium.purchase_id", json!({})).ok().and_then(|v| v["purchaseId"].as_str().map(str::to_string));
        c_string(id.unwrap_or_default())
    }

    /// Frees a string the two above answered.
    ///
    /// # Safety
    /// `s` is null or came from `mv_store_verify` or `mv_store_account_token`, and is freed once.
    #[no_mangle]
    pub unsafe extern "C" fn mv_free_string(s: *mut c_char) {
        if !s.is_null() {
            // SAFETY: made by `CString::into_raw` in `c_string`.
            drop(unsafe { CString::from_raw(s) });
        }
    }
}

#[cfg(not(all(target_os = "macos", feature = "appstore")))]
mod imp {
    use super::{Reply, StoreError};

    fn none() -> Reply {
        Err(StoreError::new("UNSUPPORTED", "this build has no store"))
    }

    pub async fn products() -> Reply { none() }
    pub async fn purchase(_id: String) -> Reply { none() }
    pub async fn restore() -> Reply { none() }
    pub async fn refresh() -> Reply { none() }
    pub fn start(_app: &tauri::AppHandle) {}
}

#[cfg(test)]
mod tests {
    use super::verdict;
    use serde_json::json;

    #[test]
    fn premium_ends_only_when_the_server_answered_for_every_subscription() {
        let on = json!({ "verify": { "answered": true, "premium": { "premium": true } } });
        let off = json!({ "verify": { "answered": true, "premium": { "premium": false } } });
        let refused = json!({ "verify": { "answered": true, "code": "REFUSED" } });
        let offline = json!({ "verify": { "answered": false, "code": "NETWORK" } });
        assert_eq!(verdict(&[]), Some(false));
        assert_eq!(verdict(&[off.clone(), refused]), Some(false));
        assert_eq!(verdict(&[off.clone(), offline]), None);
        assert_eq!(verdict(&[off, on]), Some(true));
    }
}
