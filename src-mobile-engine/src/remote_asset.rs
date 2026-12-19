//! `mobile.fetchRemoteAsset {url, accountEmail?}` -> `{mime, base64, bytes}`: desktop's
//! `fetch_remote_asset` (a message export mirrors the message's remote images into the file) on
//! the phone. The same rules as desktop, through core's `export_fetch`: http(s) to a public
//! address only (core's SSRF gate, checked before the cache is looked at, so a refused URL is
//! never fetched nor answered), images, fonts and stylesheets only, at most 5 MB. The fetch shows
//! on Network Activity as the account's (`accountEmail`).
//!
//! Each fetched asset is kept as `<cache_dir>/remote/<account id hash>/<url hash>` (its mime type,
//! a newline, its bytes), and a later export of the same URL for the account reads it. The
//! account is the one `accountEmail` belongs to (its login, `sendAs` or an alias, in any case);
//! an address no account owns is answered, not kept, so no file outlives its account. The files
//! share the body cache's budget (`body.rs`), an LRU by modification time (a hit bumps it), oldest
//! first, never the file just written: they get the cap less what the unpinned bodies hold, and
//! bodies evict to the cap less what they hold. Removing the account drops its directory, as it
//! drops its bodies; the OS may purge the cache dir as a whole.

use crate::db::{Engine, Shared};
use crate::rpc::{parse, RpcError};
use base64::Engine as _;
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const DIR: &str = "remote";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    url: String,
    #[serde(default)]
    account_email: Option<String>,
}

fn hash(s: &str) -> String {
    Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn account_dir(cache_dir: &Path, account_id: &str) -> PathBuf {
    cache_dir.join(DIR).join(hash(account_id))
}

/// The account `email` belongs to: its login, `sendAs` or an alias, in any case.
fn account_of(c: &Connection, email: &str) -> rusqlite::Result<Option<String>> {
    if email.trim().is_empty() {
        return Ok(None);
    }
    let mut st = c.prepare_cached("SELECT id, email FROM accounts ORDER BY id")?;
    let accounts = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, login) in accounts {
        if crate::account_settings::may_send_from(c, &id, &login, email)? {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// What the kept assets hold, in bytes (every account's).
pub(crate) fn bytes(cache_dir: &Path) -> u64 {
    files_of(&cache_dir.join(DIR)).iter().map(|f| f.1).sum()
}

/// `(modified, length, path)` of every kept asset under `root`.
fn files_of(root: &Path) -> Vec<(SystemTime, u64, PathBuf)> {
    fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .flat_map(|d| fs::read_dir(d.path()).into_iter().flatten().flatten())
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            m.is_file().then(|| (m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len(), e.path()))
        })
        .collect()
}

/// The assets' share of the body cache's budget: its cap less what the unpinned bodies hold.
fn budget(shared: &Shared) -> u64 {
    crate::body::cap(shared).saturating_sub(crate::body::unpinned_bytes(shared).unwrap_or(0).max(0) as u64)
}

/// The kept asset of `url` in `dir`, else `fetch`'s, kept; then the oldest files of the whole
/// cache go until it fits `cap`.
fn cached_or(dir: &Path, url: &str, cap: u64, fetch: impl FnOnce() -> Result<(String, Vec<u8>), String>) -> Result<(String, Vec<u8>), String> {
    let path = dir.join(hash(url));
    if let Ok(raw) = fs::read(&path) {
        if let Some(nl) = raw.iter().position(|&b| b == b'\n') {
            // Newest in the LRU.
            let _ = fs::File::options().write(true).open(&path).and_then(|f| f.set_modified(SystemTime::now()));
            return Ok((String::from_utf8_lossy(&raw[..nl]).into_owned(), raw[nl + 1..].to_vec()));
        }
    }
    let (mime, bytes) = fetch()?;
    // Kept only if it can be: the export has its answer either way.
    // Its own name: two exports of one image at once never share a half-written file.
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let tmp = path.with_extension(format!("{}-{}.tmp", std::process::id(), SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
    let kept = fs::create_dir_all(dir).and_then(|()| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(mime.as_bytes())?;
        f.write_all(b"\n")?;
        f.write_all(&bytes)?;
        drop(f);
        fs::rename(&tmp, &path)
    });
    if kept.is_err() {
        let _ = fs::remove_file(&tmp);
    } else if let Some(root) = dir.parent() {
        evict(root, cap, &path);
    }
    Ok((mime, bytes))
}

/// Deletes the least recently used files under `root` (every account's) until their total is at
/// most `cap`, never `keep`.
fn evict(root: &Path, cap: u64, keep: &Path) {
    let mut files = files_of(root);
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    files.sort();
    for (_, len, path) in files {
        if total <= cap {
            break;
        }
        if path != keep && fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

/// Drops the account's kept assets (account removal).
pub(crate) fn forget_account(cache_dir: &Path, account_id: &str) {
    let _ = fs::remove_dir_all(account_dir(cache_dir, account_id));
}

pub(crate) fn fetch(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    mailvault_core::guarded_http::validate_url(&p.url).map_err(RpcError::Invalid)?;
    let email = p.account_email.unwrap_or_default();
    let account = engine.read(|c| account_of(c, &email)).map_err(|e| RpcError::Internal(e.to_string()))?;
    let url = p.url.clone();
    let get = move || {
        crate::net::block_on(mailvault_core::net_activity::with_account(email, async move { mailvault_core::export_fetch::fetch(&url).await }))
    };
    let (mime, bytes) = match account {
        Some(id) => cached_or(&account_dir(engine.cache_dir(), &id), &p.url, budget(engine.shared()), get),
        None => get(),
    }
    .map_err(RpcError::Internal)?;
    Ok(json!({ "mime": mime, "base64": base64::engine::general_purpose::STANDARD.encode(&bytes), "bytes": bytes.len() }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::Cell;
    use std::sync::Arc;
    use std::time::{Duration, SystemTime};

    fn engine() -> (tempfile::TempDir, Engine) {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        (tmp, e)
    }

    fn files(root: &Path) -> usize {
        walk(root).len()
    }

    fn walk(root: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(root).into_iter().flatten().flatten() {
            if e.path().is_dir() {
                out.extend(walk(&e.path()));
            } else {
                out.push(e.path());
            }
        }
        out
    }

    fn png(n: u8) -> Result<(String, Vec<u8>), String> {
        Ok(("image/png".into(), vec![n; 10]))
    }

    #[test]
    fn an_asset_is_fetched_once_then_answered_from_its_file() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = account_dir(tmp.path(), "a1");
        let calls = Cell::new(0);
        let get = || {
            calls.set(calls.get() + 1);
            png(1)
        };
        assert_eq!(cached_or(&dir, "https://x.org/a.png", u64::MAX, get).unwrap(), png(1).unwrap());
        assert_eq!(cached_or(&dir, "https://x.org/a.png", u64::MAX, get).unwrap(), png(1).unwrap());
        assert_eq!(calls.get(), 1, "the second ask reads the file");
        assert_eq!(files(tmp.path()), 1);
    }

    /// The files are held as the body cache holds an unpinned body: past the cap, the least
    /// recently used go first, never the one just written.
    #[test]
    fn past_the_cap_the_least_recently_used_assets_go() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = account_dir(tmp.path(), "a1");
        let other = account_dir(tmp.path(), "a2");
        let age = |dir: &Path, secs: u64| {
            for f in walk(dir) {
                std::fs::File::options().write(true).open(&f).unwrap().set_modified(SystemTime::now() - Duration::from_secs(secs)).unwrap();
            }
        };
        // Each file holds "image/png\n" and 10 bytes: 20 bytes.
        cached_or(&dir, "https://x.org/a.png", 45, || png(1)).unwrap();
        age(&dir, 100);
        cached_or(&other, "https://x.org/b.png", 45, || png(2)).unwrap();
        age(&other, 50);
        cached_or(&dir, "https://x.org/c.png", 45, || png(3)).unwrap();
        assert_eq!(files(tmp.path()), 2, "the oldest went, across accounts");
        let refetched = Cell::new(false);
        cached_or(&dir, "https://x.org/a.png", u64::MAX, || {
            refetched.set(true);
            png(1)
        })
        .unwrap();
        assert!(refetched.get(), "a was the one evicted");
    }

    /// Account `a1` signing in as me@x.org, sending also as alias@x.org.
    fn with_account(e: &Engine) {
        e.write(|c| {
            c.execute(
                "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms) VALUES ('a1', 'me@x.org', '', 'h', 993, 'ssl', 0)",
                [],
            )?;
            c.execute("INSERT INTO settings (key, value) VALUES ('acct.a1.sendAs', 'alias@x.org')", [])
        })
        .unwrap();
    }

    #[test]
    fn a_url_desktop_refuses_is_never_fetched() {
        let (tmp, e) = engine();
        for url in ["file:///etc/passwd", "ftp://x.test/a.png", "http://127.0.0.1/x.png", "https://user:pw@x.test/a.png"] {
            let err = e.rpc("mobile.fetchRemoteAsset", json!({ "url": url, "accountEmail": "me@x.org" })).unwrap_err();
            assert_eq!(err.code(), "INVALID", "{url}: {err}");
        }
        assert_eq!(files(&tmp.path().join("cache").join("remote")), 0);
    }

    /// An asset is kept under the account the address belongs to (its login or an address it
    /// sends as, in any case), so it goes with the account.
    #[test]
    fn a_kept_asset_answers_without_the_network() {
        let (tmp, e) = engine();
        with_account(&e);
        // `.invalid` never resolves: only the kept file can answer.
        let url = "https://assets.invalid/a.png";
        cached_or(&account_dir(&tmp.path().join("cache"), "a1"), url, u64::MAX, || Ok(("image/png".into(), b"ABC".to_vec()))).unwrap();
        for email in ["me@x.org", "Alias@X.org"] {
            let v = e.rpc("mobile.fetchRemoteAsset", json!({ "url": url, "accountEmail": email }));
            assert!(v.is_ok(), "{email}: {v:?}");
            assert_eq!(v.unwrap(), json!({ "mime": "image/png", "base64": "QUJD", "bytes": 3 }));
        }
    }

    #[test]
    fn removing_the_account_drops_its_assets() {
        let (tmp, e) = engine();
        with_account(&e);
        let cache = tmp.path().join("cache");
        cached_or(&account_dir(&cache, "a1"), "https://x.org/a.png", u64::MAX, || png(1)).unwrap();
        cached_or(&account_dir(&cache, "a2"), "https://x.org/a.png", u64::MAX, || png(1)).unwrap();
        e.rpc("mobile.accounts.remove", json!({ "accountId": "a1" })).unwrap();
        assert_eq!(files(&cache.join("remote")), 1, "only the other account's stays");
    }

    /// The assets get what the unpinned bodies leave of the body cache's cap.
    #[test]
    fn assets_share_the_body_caches_budget() {
        let (tmp, e) = engine();
        e.shared().body_cap.store(100, std::sync::atomic::Ordering::SeqCst);
        e.write(|c| c.execute("INSERT INTO bodies (account_id, folder, uid, bytes) VALUES ('a1', 'INBOX', 1, 90)", [])).unwrap();
        assert_eq!(budget(e.shared()), 10);
        let cache = tmp.path().join("cache");
        cached_or(&account_dir(&cache, "a1"), "https://x.org/a.png", u64::MAX, || png(1)).unwrap();
        assert_eq!(bytes(&cache), 20);
    }
}
