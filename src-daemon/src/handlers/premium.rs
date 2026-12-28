//! `premium.*`: Premium bought from the App Store (Mac App Store build only; any other build
//! answers `UNSUPPORTED`: it sells through the website). StoreKit runs in the app shell, which
//! hands each signed transaction over here; this asks the billing server
//! (`mailvault_core::store_billing`) and keeps its answer in `<app_dir>/premium-store.json`.
//!
//! - `premium.purchase_id {}` -> `{purchaseId}`: the UUID a purchase carries (`appAccountToken`),
//!   made by the server for this install's anonymous account and kept in the keychain.
//! - `premium.verify {jws, restore?, appTransaction?}` -> the status, `premium` being this
//!   transaction's own verdict. An entitled one is kept; a "no" ends nothing by itself, since an old
//!   transaction may come beside the live one.
//! - `premium.none {}` -> status: the App Store account holds no subscription of ours now.
//! - `premium.status {}` -> `{premium, source, expiresMs, store?}`, from the kept answer.
//!
//! Errors are codes the app words itself: `NETWORK`, `RATE_LIMITED` (ask again later), `REFUSED`,
//! `INSTALL_LIMIT`, `INVALID`, `INTERNAL`. The install id, the purchase id's proof, stays in the
//! keychain; it and the receipt are never logged nor answered.

use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use mailvault_core::clock::now_ms;
use mailvault_core::store_billing::{self as store, Fail, StorePlan};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const PURCHASE_ID: &str = "premium.purchase_id";
const VERIFY: &str = "premium.verify";
const NONE: &str = "premium.none";
const STATUS: &str = "premium.status";

const KEY_INSTALL: &str = "premium.installId";
const KEY_PURCHASE: &str = "premium.purchaseId";

/// One call at a time: two first purchases must not make two install ids, and the last answer wins.
static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Kept {
    entitled: bool,
    expires_ms: i64,
    store: Option<StorePlan>,
}

fn path(app_dir: &Path) -> PathBuf {
    app_dir.join("premium-store.json")
}

/// A file that does not read is no Premium; the shell hands the subscription over at each launch.
fn load(app_dir: &Path) -> Kept {
    std::fs::read(path(app_dir)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save(app_dir: &Path, kept: &Kept) -> Result<(), &'static str> {
    let text = serde_json::to_string(kept).map_err(|_| "INTERNAL")?;
    mailvault_core::fsx::write_atomic(&path(app_dir), text.as_bytes()).map_err(|_| "INTERNAL")
}

fn status(kept: &Kept, now: i64) -> Value {
    if kept.entitled && now < kept.expires_ms {
        json!({ "premium": true, "source": "apple", "expiresMs": kept.expires_ms, "store": kept.store })
    } else {
        json!({ "premium": false, "source": null, "expiresMs": null })
    }
}

fn code(f: Fail) -> &'static str {
    match f {
        Fail::Network => "NETWORK",
        Fail::RateLimited => "RATE_LIMITED",
        Fail::InstallLimit => "INSTALL_LIMIT",
        _ => "REFUSED",
    }
}

async fn secret(name: &'static str) -> Result<Option<String>, &'static str> {
    tokio::task::spawn_blocking(move || crate::credentials::premium_secret(name)).await.map_err(|_| "INTERNAL")?.map_err(|_| "INTERNAL")
}

async fn keep_secret(name: &'static str, value: String) -> Result<(), &'static str> {
    tokio::task::spawn_blocking(move || crate::credentials::set_premium_secret(name, &value)).await.map_err(|_| "INTERNAL")?.map_err(|_| "INTERNAL")
}

/// This install's id, made on first use. A keychain that cannot be read is an error, never a reason
/// to make a second id.
async fn install_id() -> Result<String, &'static str> {
    if let Some(id) = secret(KEY_INSTALL).await? {
        return Ok(id);
    }
    let id = mailvault_core::people::model::new_id();
    keep_secret(KEY_INSTALL, id.clone()).await?;
    Ok(id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VerifyParams {
    jws: String,
    #[serde(default)]
    restore: bool,
    #[serde(default)]
    app_transaction: Option<String>,
}

async fn run(app_dir: &Path, method: &str, params: &Value, now: i64) -> Result<Value, &'static str> {
    let _one = ONE.lock().await;
    match method {
        PURCHASE_ID => {
            let id = match secret(KEY_PURCHASE).await? {
                Some(id) => id,
                None => {
                    let id = store::purchase_id(&install_id().await?).await.map_err(code)?;
                    keep_secret(KEY_PURCHASE, id.clone()).await?;
                    id
                }
            };
            Ok(json!({ "purchaseId": id }))
        }
        VERIFY => {
            let p: VerifyParams = serde_json::from_value(params.clone()).map_err(|_| "INVALID")?;
            if p.jws.trim().is_empty() {
                return Err("INVALID");
            }
            let answer = store::verify_apple(&p.jws, &install_id().await?, p.restore, p.app_transaction.as_deref()).await.map_err(code)?;
            // The expiry on this Mac's clock, when that is more than five minutes off the server's.
            let off = answer.server_ms.map_or(0, |s| s - now);
            let expires_ms = if off.abs() > 5 * 60_000 { answer.expires_ms - off } else { answer.expires_ms };
            let kept = Kept { entitled: answer.entitled, expires_ms, store: answer.plan };
            let said = status(&kept, now);
            if said["premium"] == true {
                save(app_dir, &kept)?;
            }
            Ok(said)
        }
        NONE => {
            save(app_dir, &Kept::default())?;
            Ok(status(&Kept::default(), now))
        }
        _ => Ok(status(&load(app_dir), now)),
    }
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    if !matches!(method, PURCHASE_ID | VERIFY | NONE | STATUS) {
        return None;
    }
    let answer = if mailvault_core::external_backup::store_build() {
        run(&state.app_dir, method, params, now_ms()).await
    } else {
        Err("UNSUPPORTED")
    };
    Some(match answer {
        Ok(v) => RpcResponse::success(id, v),
        Err(code) => RpcResponse::error(id, ipc::INTERNAL_ERROR, code),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    const UUID: &str = "6f1c0c62-2f0b-4d1a-9d0e-0a8f3a1b2c3d";

    /// Answers `replies` in turn, one connection each, and gives back the bodies it was sent.
    fn server(replies: Vec<(u16, Value)>) -> std::sync::mpsc::Receiver<Value> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        std::env::set_var("MV_BILLING_BASE", format!("http://{}", listener.local_addr().unwrap()));
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for (status, reply) in replies {
                let (mut sock, _) = listener.accept().unwrap();
                let (mut buf, mut chunk) = (Vec::new(), [0u8; 4096]);
                let body = loop {
                    let n = sock.read(&mut chunk).unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).into_owned();
                    let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                    let want: usize = head.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length: ").and_then(|v| v.parse().ok())).unwrap_or(0);
                    if body.len() >= want {
                        break body.to_string();
                    }
                };
                tx.send(serde_json::from_str(&body).unwrap_or(Value::Null)).unwrap();
                let reply = reply.to_string();
                write!(sock, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{reply}", reply.len()).unwrap();
            }
        });
        rx
    }

    // One test: the server's address is a process-wide variable.
    #[tokio::test]
    async fn a_store_purchase_becomes_premium_and_ends_when_the_store_holds_none() {
        let dir = tempfile::tempdir().unwrap();
        let now = now_ms();
        let live = json!({ "entitled": true, "expiresMs": now + 86_400_000, "productId": "com.mailvault.app.premium.yearly", "trial": true, "autoRenew": false });
        let asked = server(vec![
            (503, json!({})),
            (200, json!({ "purchaseId": UUID })),
            (200, live),
            (200, json!({ "entitled": false, "expiresMs": now - 1 })),
            (409, json!({ "error": "install_limit" })),
            (400, json!({ "error": "invalid_receipt" })),
        ]);

        // No answer: no purchase starts, and the next tap asks again with the same install id.
        assert_eq!(run(dir.path(), PURCHASE_ID, &json!({}), now).await, Err("NETWORK"));
        assert_eq!(run(dir.path(), PURCHASE_ID, &json!({}), now).await, Ok(json!({ "purchaseId": UUID })));
        let install = asked.recv().unwrap()["installId"].clone();
        assert_eq!(install.as_str().unwrap().len(), 36);
        assert_eq!(asked.recv().unwrap()["installId"], install);
        // Kept: no call.
        assert_eq!(run(dir.path(), PURCHASE_ID, &json!({}), now).await, Ok(json!({ "purchaseId": UUID })));

        assert_eq!(run(dir.path(), STATUS, &json!({}), now).await.unwrap()["premium"], false);
        let on = run(dir.path(), VERIFY, &json!({ "jws": "J" }), now).await.unwrap();
        assert_eq!(on["premium"], true);
        assert_eq!(on["store"], json!({ "productId": "com.mailvault.app.premium.yearly", "trial": true, "autoRenew": false }));
        assert_eq!(asked.recv().unwrap(), json!({ "signedTransaction": "J", "installId": install }));
        assert_eq!(run(dir.path(), STATUS, &json!({}), now).await.unwrap(), on);
        assert_eq!(run(dir.path(), STATUS, &json!({}), now + 90_000_000).await.unwrap()["premium"], false, "past its end");

        // An old transaction's "no", and refusals, leave the live subscription alone.
        assert_eq!(run(dir.path(), VERIFY, &json!({ "jws": "OLD" }), now).await.unwrap()["premium"], false);
        assert_eq!(run(dir.path(), VERIFY, &json!({ "jws": "J", "restore": true, "appTransaction": "A" }), now).await, Err("INSTALL_LIMIT"));
        asked.recv().unwrap();
        assert_eq!(asked.recv().unwrap(), json!({ "signedTransaction": "J", "installId": install, "restore": true, "signedAppTransaction": "A" }));
        assert_eq!(run(dir.path(), VERIFY, &json!({ "jws": "BAD" }), now).await, Err("REFUSED"));
        assert_eq!(run(dir.path(), VERIFY, &json!({ "jws": " " }), now).await, Err("INVALID"));
        assert_eq!(run(dir.path(), STATUS, &json!({}), now).await.unwrap(), on);

        assert_eq!(run(dir.path(), NONE, &json!({}), now).await.unwrap()["premium"], false);
        assert_eq!(run(dir.path(), STATUS, &json!({}), now).await.unwrap()["premium"], false);
    }
}
