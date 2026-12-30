//! `mobile.export.file {name, mime, base64}` -> `{path, name, mime}`: desktop's Export message on the
//! phone. The page renders the message as desktop does (an HTML page
//! or a PNG, both drawn in the web view), and this writes the bytes as `<cache>/att/<sha-256>`, the
//! one place the share sheet takes a file from (`mobile_share_file`), where the attachment cache's
//! LRU ages it out like any other file. An archived message's own `.eml` (`message/rfc822`) goes the
//! same way and is free, as on desktop, and so does a file of a mail (`application/octet-stream`: an
//! attachment beside an export; the reply names its type by its name). The rest is Premium, as on desktop (`PREMIUM_REQUIRED`); at most
//! [`MAX_BYTES`] (`TOO_LARGE`); only the types desktop exports (`INVALID`).
use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use base64::Engine as _;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};

pub(crate) const MAX_BYTES: usize = 40 * 1024 * 1024;
const EML: &str = "message/rfc822";
/// A file as a mail holds it: an attachment beside an export, a picture saved out of a mail.
const FILE: &str = "application/octet-stream";
const TYPES: [&str; 4] = ["image/png", "text/html", EML, FILE];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    name: String,
    mime: String,
    base64: String,
}

pub(crate) fn write(dir: &Path, bytes: &[u8]) -> std::io::Result<PathBuf> {
    use sha2::{Digest, Sha256};
    std::fs::create_dir_all(dir)?;
    let name: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
    let path = dir.join(&name);
    let tmp = dir.join(format!("{name}.export"));
    let mut f = std::fs::File::create(&tmp)?;
    let written = f.write_all(bytes).and_then(|()| f.sync_all());
    drop(f);
    if let Err(e) = written.and_then(|()| std::fs::rename(&tmp, &path)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(path)
}

pub(crate) fn file(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    if !TYPES.contains(&p.mime.as_str()) {
        return Err(RpcError::Invalid("mime must be image/png, text/html, message/rfc822 or application/octet-stream".into()));
    }
    let name = p.name.trim();
    if name.is_empty() || name.contains(['/', '\\']) {
        return Err(RpcError::Invalid("name must be a file name".into()));
    }
    if p.mime != EML && p.mime != FILE && !crate::premium::active(engine.shared()) {
        return Err(RpcError::Premium("PREMIUM_REQUIRED"));
    }
    // Four base64 characters are three bytes: refused before decoding.
    if p.base64.len() / 4 * 3 > MAX_BYTES {
        return Err(RpcError::TooLarge { message: "the file is over 40 MB".into(), limit_bytes: MAX_BYTES as u64 });
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(p.base64.as_bytes())
        .map_err(|_| RpcError::Invalid("base64 does not decode".into()))?;
    if bytes.is_empty() {
        return Err(RpcError::Invalid("the file is empty".into()));
    }
    let path = write(engine.attachments().dir(), &bytes).map_err(|e| RpcError::Internal(e.to_string()))?;
    let mime = if p.mime == FILE { mailvault_core::mime_types::mime_of_name(name) } else { &p.mime };
    Ok(json!({ "path": path.to_string_lossy(), "name": name, "mime": mime }))
}
