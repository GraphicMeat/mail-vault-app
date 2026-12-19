//! One remote asset (an image, font or stylesheet) fetched for a message export's mirror: the
//! daemon's `fetch_remote_asset` and the phone engine's `mobile.fetchRemoteAsset`.
//!
//! Deliberately anonymous: no Referer, capped redirects and size, no cookie store, and only
//! public http(s) addresses (`guarded_http::send_guarded`). The exported file is an archive, not
//! a session. Declared tracking pixels never get here: the export drops them before it asks.

use base64::Engine;
use serde::Serialize;
use std::time::Duration;

pub const MAX_ASSET_BYTES: usize = 5 * 1024 * 1024;
const TIMEOUT_SECS: u64 = 10;

#[derive(Serialize)]
pub struct RemoteAsset {
    pub mime: String,
    pub base64: String,
    pub bytes: usize,
}

impl RemoteAsset {
    pub fn new(mime: String, bytes: &[u8]) -> RemoteAsset {
        RemoteAsset { mime, base64: base64::engine::general_purpose::STANDARD.encode(bytes), bytes: bytes.len() }
    }
}

pub fn validate_mime(mime: &str) -> Result<(), String> {
    let base = mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if base.starts_with("image/") || base.starts_with("font/") || base == "text/css" {
        Ok(())
    } else {
        Err(format!("refused content-type: {}", base))
    }
}

pub fn check_declared_len(len: Option<usize>) -> Result<(), String> {
    match len {
        Some(n) if n > MAX_ASSET_BYTES => Err("asset over cap".into()),
        _ => Ok(()),
    }
}

/// The asset's bare mime type and its bytes.
pub async fn fetch(url: &str) -> Result<(String, Vec<u8>), String> {
    let response = crate::guarded_http::send_guarded(url, "export", Duration::from_secs(TIMEOUT_SECS), false, |c, u| c.get(u)).await?;
    if !response.status().is_success() {
        return Err(format!("http {}", response.status().as_u16()));
    }
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    validate_mime(&mime)?;
    check_declared_len(response.content_length().map(|n| n as usize))?;
    let bytes = response.bytes().await.map_err(|e| format!("read failed: {}", e))?;
    if bytes.len() > MAX_ASSET_BYTES {
        return Err("asset over cap".into());
    }
    Ok((mime.split(';').next().unwrap_or("application/octet-stream").trim().to_string(), bytes.to_vec()))
}
