//! `mobile.ocrRecognizeLines {image, mime}` -> `{supported, reason, lines: [{text, x, y, w, h}]}`:
//! desktop's `ocr_recognize_lines` (the attachment preview's selectable-text overlay) on the phone,
//! core's `ocr_lines` (Apple Vision on iOS, inside its own autorelease pool). `image` is the
//! picture's base64; `mime` is the page's hint, unused (Vision reads the bytes). The shell runs
//! each RPC on a blocking thread, so a person waiting on this never blocks another call. Vision
//! decodes the picture in the app's own process, which iOS ends past its memory limit: a picture
//! over [`MAX_BYTES`] or [`MAX_PIXELS`] (read from its header) is refused first (INVALID: the
//! preview stays a picture).
use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use base64::Engine as _;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    image: String,
    #[serde(default)]
    #[allow(dead_code)]
    mime: Option<String>,
}

/// The largest picture read: 40 MB, and 50 megapixels (200 MB decoded; a 48 MP camera photo fits).
const MAX_BYTES: usize = 40 << 20;
const MAX_PIXELS: u64 = 50_000_000;

pub(crate) fn recognize_lines(_: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    let too_large = || RpcError::Invalid("ocr: the image is too large".into());
    if p.image.len() / 4 * 3 > MAX_BYTES {
        return Err(too_large());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(p.image.trim())
        .map_err(|e| RpcError::Invalid(format!("ocr: image is not base64: {e}")))?;
    // A header imagesize cannot read goes to Vision, which refuses what it cannot decode.
    if imagesize::blob_size(&bytes).is_ok_and(|s| s.width as u64 * s.height as u64 > MAX_PIXELS) {
        return Err(too_large());
    }
    let lines = mailvault_core::ocr_lines::recognize_lines(&bytes).map_err(RpcError::Internal)?;
    serde_json::to_value(lines).map_err(|e| RpcError::Internal(e.to_string()))
}
