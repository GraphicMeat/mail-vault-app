//! Account pictures from Gravatar: the desktop daemon (`handlers/unsubscribe.rs`, `gravatar`) and
//! the phone engine (`src-mobile-engine/src/gravatar.rs`) both ask through [`fetch`]. The address
//! never leaves as text: Gravatar gets the SHA-256 of the trimmed, lowercased address, with
//! `d=404` so an address without a picture answers 404 (no default silhouette). The picture comes
//! back as a data URI, so the webview never loads gravatar.com itself.

use base64::Engine as _;
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::time::Duration;

/// The largest picture kept (bytes).
pub const MAX_BYTES: usize = 256 * 1024;
/// How long an answer, picture or none, is kept.
pub const TTL_MS: i64 = 7 * crate::clock::DAY_MS;
/// The pixel size asked for (the largest avatar the apps draw, at 2x and more).
pub const SIZE: u32 = 160;
/// The cache key prefix in `bimi_cache` (a DNS name never holds a colon, so no domain collides).
pub const CACHE_PREFIX: &str = "gravatar:";

/// The longest own picture an app keeps (characters of its data URL).
pub const OWN_MAX_CHARS: usize = 200 * 1024;
const TIMEOUT: Duration = Duration::from_secs(10);

/// The image types a Gravatar picture may be.
const TYPES: &[&str] = &["image/png", "image/jpeg", "image/webp", "image/gif"];

/// The hex SHA-256 of the trimmed, lowercased `address`; `None` when it is not an address.
fn address_hash(address: &str) -> Option<String> {
    let address = address.trim().to_lowercase();
    let at = address.find('@')?;
    if at == 0 || at + 1 == address.len() || address.chars().any(char::is_whitespace) {
        return None;
    }
    Some(format!("{:x}", Sha256::digest(address.as_bytes())))
}

/// The lookup URL for `address`, `None` when it is not an address.
pub fn avatar_url(address: &str) -> Option<String> {
    address_hash(address).map(|hash| format!("https://gravatar.com/avatar/{hash}?s={SIZE}&d=404"))
}

/// The image type a `Content-Type` names, when it is one a picture may be.
fn picture_type(content_type: &str) -> Option<&'static str> {
    let mime = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    TYPES.iter().copied().find(|t| *t == mime)
}

/// What a response says: `Ok(Some(data URI))` a picture, `Ok(None)` a definitive "no picture"
/// (404, not an image, too large), `Err` a failure that says nothing about the address.
pub fn classify(status: u16, content_type: &str, body: &[u8]) -> Result<Option<String>, String> {
    if status >= 500 || status == 429 {
        return Err(format!("http {status}"));
    }
    if !(200..300).contains(&status) || body.is_empty() || body.len() > MAX_BYTES {
        return Ok(None);
    }
    Ok(picture_type(content_type).map(|mime| format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(body))))
}

/// Asks Gravatar for `address`'s picture, through the SSRF gate (https only), purpose "account
/// picture". The caller names the account on Network Activity (`net_activity::with_account`).
pub async fn fetch(address: &str) -> Result<Option<String>, String> {
    let Some(url) = avatar_url(address) else { return Ok(None) };
    crate::net_activity::with_purpose("account picture", async {
        let mut response = crate::guarded_http::send_guarded(&url, "account picture", TIMEOUT, true, |c, u| c.get(u)).await?;
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        if !(200..300).contains(&status) || picture_type(&content_type).is_none() || response.content_length().is_some_and(|n| n as usize > MAX_BYTES) {
            return classify(status, &content_type, &[]);
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|e| format!("read failed: {e}"))? {
            body.extend_from_slice(&chunk);
            if body.len() > MAX_BYTES {
                return Ok(None);
            }
        }
        classify(status, &content_type, &body)
    })
    .await
}

/// The cache key for `address` (`gravatar:<sha256>`: the address itself is not stored), `None`
/// when it is not an address.
pub fn cache_key(address: &str) -> Option<String> {
    address_hash(address).map(|hash| format!("{CACHE_PREFIX}{hash}"))
}

/// A kept answer: `Some(Some(uri))` a picture, `Some(None)` none, `None` nothing kept (or expired).
pub fn cache_get(conn: &Connection, key: &str, now_ms: i64) -> Result<Option<Option<String>>, String> {
    Ok(crate::app_db::unsubscribe::bimi_get(conn, key, now_ms)?.map(|hit| hit.and_then(|bytes| String::from_utf8(bytes).ok())))
}

/// Keeps an answer for [`TTL_MS`].
pub fn cache_put(conn: &Connection, key: &str, image: Option<&str>, now_ms: i64) -> Result<(), String> {
    crate::app_db::unsubscribe::bimi_put(conn, key, image.map(str::as_bytes), now_ms + TTL_MS)
}

/// An own picture the apps keep: a png, jpeg or webp base64 data URL under [`OWN_MAX_CHARS`],
/// never a path (desktop's `isAccountImage`, src/utils/accountAvatar.js).
pub fn own_picture_ok(value: &str) -> bool {
    if value.len() > OWN_MAX_CHARS {
        return false;
    }
    let Some(data) = ["data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,"].iter().find_map(|p| value.strip_prefix(p)) else {
        return false;
    };
    let trimmed = data.trim_end_matches('=');
    !trimmed.is_empty() && data.len() - trimmed.len() <= 2 && trimmed.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_is_the_sha256_of_the_trimmed_lowercased_address_with_d_404() {
        // sha256("test@example.com")
        let want = "https://gravatar.com/avatar/973dfe463ec85785f5f95af5ba3906eedb2d931c24e69824a89ea65dba4e813b?s=160&d=404";
        assert_eq!(avatar_url("test@example.com").as_deref(), Some(want));
        assert_eq!(avatar_url("  Test@Example.COM ").as_deref(), Some(want));
        assert_eq!(avatar_url("not an address"), None);
        assert_eq!(avatar_url(""), None);
    }

    #[test]
    fn only_a_small_image_is_a_picture() {
        assert_eq!(classify(200, "image/png", b"\x89PNG").unwrap().as_deref(), Some("data:image/png;base64,iVBORw=="));
        assert_eq!(classify(200, "image/jpeg; charset=binary", b"x").unwrap().as_deref(), Some("data:image/jpeg;base64,eA=="));
        assert_eq!(classify(404, "text/html", b"not found").unwrap(), None, "d=404: no picture");
        assert_eq!(classify(200, "text/html", b"<html>").unwrap(), None, "not an image");
        assert_eq!(classify(200, "image/svg+xml", b"<svg/>").unwrap(), None, "svg is not a photo type");
        assert_eq!(classify(200, "image/png", &vec![0u8; MAX_BYTES + 1]).unwrap(), None, "too large");
        assert!(classify(503, "text/html", b"").is_err(), "a server error says nothing");
    }

    #[test]
    fn answers_are_kept_under_a_hashed_key() {
        let key = cache_key(" Test@Example.com").unwrap();
        assert_eq!(key, "gravatar:973dfe463ec85785f5f95af5ba3906eedb2d931c24e69824a89ea65dba4e813b");
        assert!(!key.contains('@'));
        assert_eq!(cache_key("nope"), None);
        let dir = std::env::temp_dir().join(format!("mv-gravatar-{}", uuid::Uuid::new_v4()));
        let c = &crate::app_db::db::open(&dir).unwrap();
        assert_eq!(cache_get(c, &key, 0).unwrap(), None);
        cache_put(c, &key, Some("data:image/png;base64,eA=="), 0).unwrap();
        assert_eq!(cache_get(c, &key, 1).unwrap(), Some(Some("data:image/png;base64,eA==".to_string())));
        assert_eq!(cache_get(c, &key, TTL_MS).unwrap(), None, "expired");
        cache_put(c, "gravatar:none", None, 0).unwrap();
        assert_eq!(cache_get(c, "gravatar:none", 1).unwrap(), Some(None));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_own_picture_is_a_small_image_data_url() {
        assert!(own_picture_ok("data:image/png;base64,iVBORw0KGgo="));
        assert!(own_picture_ok("data:image/webp;base64,UklGR"));
        assert!(!own_picture_ok("/Users/me/me.png"));
        assert!(!own_picture_ok("data:image/svg+xml;base64,PHN2Zy8+"));
        assert!(!own_picture_ok("data:image/png;base64,<script>"));
        assert!(!own_picture_ok(&format!("data:image/png;base64,{}", "A".repeat(OWN_MAX_CHARS))));
    }
}
