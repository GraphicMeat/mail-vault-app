//! `mobile.ocrRecognizeLines {image, mime}`: the attachment preview's text overlay on the phone,
//! the daemon's `ocr_recognize_lines` (core `ocr_lines`: Apple Vision on Apple systems, Windows
//! OCR on Windows) in its reply shape `{supported, reason, lines: [{text, x, y, w, h}]}`.

use base64::Engine as _;
use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::{json, Value};
use std::sync::Arc;

fn open() -> (tempfile::TempDir, Engine) {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    (tmp, e)
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[test]
fn ocr_answers_the_daemons_shape_for_a_picture_with_text() {
    let (_tmp, e) = open();
    let png = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../src-core/tests/fixtures/hello_top.png")).unwrap();
    let out = e.rpc("mobile.ocrRecognizeLines", json!({ "image": b64(&png), "mime": "image/png" })).expect("ocr reply");
    if cfg!(any(target_os = "macos", target_os = "ios", windows)) {
        assert_eq!(out["supported"], json!(true), "{out}");
        assert_eq!(out["reason"], Value::Null);
        let lines = out["lines"].as_array().unwrap();
        let hello = lines
            .iter()
            .find(|l| l["text"].as_str().is_some_and(|t| t.to_lowercase().contains("hello")))
            .unwrap_or_else(|| panic!("no hello line: {out}"));
        for key in ["x", "y", "w", "h"] {
            assert!(hello[key].as_f64().is_some_and(|v| (0.0..=1.0).contains(&v)), "{key} in 0..1: {hello}");
        }
        assert!(hello["y"].as_f64().unwrap() < 0.3, "top-left origin: the text sits near the top: {hello}");
    } else {
        assert_eq!(out, json!({ "supported": false, "reason": "unsupported-platform", "lines": [] }));
    }
}

#[test]
fn ocr_refuses_bytes_that_are_not_base64_and_pictures_that_do_not_decode() {
    let (_tmp, e) = open();
    let bad = e.rpc("mobile.ocrRecognizeLines", json!({ "image": "not base64 !!", "mime": "image/png" })).unwrap_err();
    assert_eq!(bad.code(), "INVALID", "{bad}");
    let r = e.rpc("mobile.ocrRecognizeLines", json!({ "image": b64(b"definitely not an image"), "mime": "image/png" }));
    if cfg!(any(target_os = "macos", target_os = "ios", windows)) {
        assert_eq!(r.unwrap_err().code(), "INTERNAL");
    } else {
        assert_eq!(r.unwrap()["supported"], json!(false));
    }
}

/// A picture too large to decode in the app's memory is refused before Vision sees it: by its
/// bytes, and by its pixels (read from its header).
#[test]
fn ocr_refuses_a_picture_too_large_for_memory() {
    let (_tmp, e) = open();
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    png.extend(30_000u32.to_be_bytes());
    png.extend(30_000u32.to_be_bytes());
    png.extend([8, 6, 0, 0, 0, 0, 0, 0, 0]);
    let huge = e.rpc("mobile.ocrRecognizeLines", json!({ "image": b64(&png), "mime": "image/png" })).unwrap_err();
    assert_eq!(huge.code(), "INVALID", "{huge}");
    let heavy = e.rpc("mobile.ocrRecognizeLines", json!({ "image": b64(&vec![0u8; 41 << 20]), "mime": "image/png" })).unwrap_err();
    assert_eq!(heavy.code(), "INVALID", "{heavy}");
}
