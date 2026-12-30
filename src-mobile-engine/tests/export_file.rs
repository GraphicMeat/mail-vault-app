//! `mobile.export.file`: an exported message's bytes (rendered by the page) written where the share
//! sheet takes files from. Premium; image and HTML only; a size cap.

use base64::Engine as _;
use mailvault_mobile_engine::{Engine, MemorySecrets};
use rusqlite::Connection;
use serde_json::json;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

fn open(dir: &std::path::Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

#[test]
fn writes_a_premium_export_into_the_share_cache() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let b64 = base64::engine::general_purpose::STANDARD.encode(b"<!doctype html><p>Hi</p>");
    let req = json!({ "name": "Invoice.html", "mime": "text/html", "base64": b64 });
    assert_eq!(e.rpc("mobile.export.file", req.clone()).unwrap_err().code(), "PREMIUM_REQUIRED");
    // An attachment beside an export, a picture out of a mail: the file as it is, free.
    let file = e.rpc("mobile.export.file", json!({ "name": "Invoice - a.pdf", "mime": "application/octet-stream", "base64": b64 })).unwrap();
    assert_eq!((&file["name"], &file["mime"]), (&json!("Invoice - a.pdf"), &json!("application/pdf")));
    drop(e);

    let state = json!({ "entitled": true, "source": "apple", "expiresMs": now_ms() + 86_400_000 * 30, "checkedMs": now_ms() }).to_string();
    Connection::open(tmp.path().join("mobile.db")).unwrap().execute("INSERT INTO settings (key, value) VALUES ('premium.state', ?1)", [&state]).unwrap();
    let e = open(tmp.path());
    let out = e.rpc("mobile.export.file", req).unwrap();
    assert_eq!(out["name"], "Invoice.html");
    assert_eq!(out["mime"], "text/html");
    let path = std::path::PathBuf::from(out["path"].as_str().unwrap());
    assert!(path.starts_with(tmp.path().join("cache")), "{path:?}");
    assert_eq!(std::fs::read(&path).unwrap(), b"<!doctype html><p>Hi</p>");

    assert!(e.rpc("mobile.export.file", json!({ "name": "a.exe", "mime": "application/x-msdownload", "base64": b64 })).is_err());
    assert!(e.rpc("mobile.export.file", json!({ "name": "../a.html", "mime": "text/html", "base64": b64 })).is_err());
    assert!(e.rpc("mobile.export.file", json!({ "name": "a.png", "mime": "image/png", "base64": "%%%" })).is_err());
    let big = "A".repeat(41 * 1024 * 1024 / 3 * 4);
    assert_eq!(e.rpc("mobile.export.file", json!({ "name": "a.png", "mime": "image/png", "base64": big })).unwrap_err().code(), "TOO_LARGE");
}
