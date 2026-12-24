//! `render.*`: the Blitz renderer. Thin: validate params, then hand the call to `RenderPool`, which
//! opens a doc on one of its workers and routes every later op on it to the worker that holds it.
use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use base64::Engine;
use serde_json::{json, Value};
use std::sync::Arc;

/// Check `render.open` params and return the frame the worker gets, with
/// defaults filled in. A bad request is refused here: the worker would drop
/// a line it cannot parse, and the caller would wait out the open timeout.
/// The size message is the error code the failure view already knows.
pub(crate) fn validate_open(p: &Value) -> Result<Value, String> {
    let html = p["html"].as_str().ok_or("html must be a string")?;
    if mailvault_render::exceeds_size_limits(html) {
        return Err("render_too_large".into());
    }
    let max_w = mailvault_render::MAX_CSS_WIDTH as u64;
    let css_width = match p["cssWidth"].as_u64() {
        Some(w) if (1..=max_w).contains(&w) => w,
        _ => return Err(format!("cssWidth must be an integer 1..={max_w}")),
    };
    let (lo, hi) = (mailvault_render::MIN_SCALE as f64, mailvault_render::MAX_SCALE as f64);
    let scale = match &p["scale"] {
        Value::Null => 1.0,
        v => match v.as_f64() {
            Some(s) if (lo..=hi).contains(&s) => s,
            _ => return Err(format!("scale must be a number {lo}..={hi}")),
        },
    };
    let allow_remote = match &p["allowRemote"] {
        Value::Null => false,
        Value::Bool(b) => *b,
        _ => return Err("allowRemote must be a boolean".into()),
    };
    Ok(json!({"html": html, "cssWidth": css_width, "scale": scale, "allowRemote": allow_remote, "theme": p["theme"].clone()}))
}

/// `render.open`'s optional `gpu`: the Settings choice, which the pool applies to the
/// workers it spawns from now on. Absent (an older shell) leaves it as it is.
pub(crate) fn open_gpu(p: &Value) -> Result<Option<bool>, &'static str> {
    match &p["gpu"] {
        Value::Null => Ok(None),
        Value::Bool(b) => Ok(Some(*b)),
        _ => Err("gpu must be a boolean"),
    }
}

/// `render.fold` params: a string id and an explicit boolean. A missing or
/// non-boolean `open` is refused, not read as "close".
pub(crate) fn validate_fold(p: &Value) -> Result<(&str, bool), &'static str> {
    let id = p["id"].as_str().ok_or("id must be a string")?;
    let open = p["open"].as_bool().ok_or("open must be a boolean")?;
    Ok((id, open))
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    let pool = &state.blitz;
    let doc = || params["docId"].as_u64().unwrap_or(0);
    let res = match method {
        "render.open" => match (validate_open(params), open_gpu(params)) {
            (Ok(frame), Ok(gpu)) => {
                if let Some(on) = gpu {
                    super::set_gpu_wanted(on);
                }
                pool.open_for(params["owner"].as_str(), frame).await
            }
            (Err(msg), _) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, &msg)),
            (_, Err(msg)) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, msg)),
        },
        "render.gpuStatus" => Ok(super::gpu_status(None, params["refresh"].as_bool() == Some(true)).await),
        "render.tile" => pool
            .for_doc(doc())
            .tile(doc(), params["index"].as_u64().unwrap_or(0) as u32)
            .await
            .map(|png| json!({"png": base64::engine::general_purpose::STANDARD.encode(png)})),
        // `settleOnly`: wait for the doc's fetches, paint nothing (an export past the image area cap draws tiles).
        "render.image" if params["settleOnly"].as_bool() == Some(true) => pool.for_doc(doc()).settle(doc()).await,
        "render.image" => pool.for_doc(doc()).image(doc()).await,
        "render.hit" => pool.for_doc(doc()).hit(doc(), params["x"].as_f64().unwrap_or(0.0) as f32, params["y"].as_f64().unwrap_or(0.0) as f32).await,
        "render.textRuns" => pool.for_doc(doc()).text_runs(doc(), params["index"].as_u64().unwrap_or(0) as u32).await,
        "render.serialize" => pool.for_doc(doc()).serialize(doc(), params["start"].clone(), params["end"].clone()).await,
        "render.fold" => match validate_fold(params) {
            Ok((fold_id, open)) => pool.for_doc(doc()).fold(doc(), fold_id, open).await,
            Err(msg) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, msg)),
        },
        "render.fonts" => super::fonts::render_fonts(state, params).await,
        "render.inspect" => pool.for_doc(doc()).inspect(doc()).await,
        "render.close" => {
            pool.for_doc(doc()).close(doc()).await;
            Ok(json!({}))
        }
        _ => return None,
    };
    Some(match res {
        Ok(v) => RpcResponse::success(id, v),
        Err(code) => RpcResponse::error(id, ipc::INTERNAL_ERROR, &code),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(p: Value) -> Value {
        validate_open(&p).expect("valid")
    }
    fn err(p: Value) -> String {
        validate_open(&p).expect_err("invalid")
    }

    #[test]
    fn defaults_are_filled_in() {
        let f = ok(json!({"html": "<p>x", "cssWidth": 600}));
        assert_eq!((f["scale"].as_f64(), f["allowRemote"].as_bool()), (Some(1.0), Some(false)));
        assert_eq!(f["cssWidth"], 600);
    }

    #[test]
    fn bad_params_are_refused_without_a_worker() {
        assert!(err(json!({"cssWidth": 600})).contains("html"));
        assert!(err(json!({"html": 5, "cssWidth": 600})).contains("html"));
        for w in [json!(null), json!(0), json!(4001), json!(-3), json!(300.5), json!("300")] {
            assert!(err(json!({"html": "x", "cssWidth": w})).contains("cssWidth"), "{w}");
        }
        for s in [json!(0.4), json!(4.1), json!("2"), json!(true)] {
            assert!(err(json!({"html": "x", "cssWidth": 300, "scale": s})).contains("scale"), "{s}");
        }
        assert!(err(json!({"html": "x", "cssWidth": 300, "allowRemote": "yes"})).contains("allowRemote"));
    }

    #[test]
    fn range_edges_are_accepted() {
        ok(json!({"html": "x", "cssWidth": 1, "scale": 0.5}));
        ok(json!({"html": "x", "cssWidth": 4000, "scale": 4.0, "allowRemote": true}));
    }

    #[test]
    fn open_gpu_is_optional_and_must_be_a_boolean() {
        assert_eq!(open_gpu(&json!({})), Ok(None));
        assert_eq!(open_gpu(&json!({"gpu": true})), Ok(Some(true)));
        assert_eq!(open_gpu(&json!({"gpu": false})), Ok(Some(false)));
        assert!(open_gpu(&json!({"gpu": "yes"})).is_err());
        // The worker frame never carries it.
        assert!(ok(json!({"html": "<p>x", "cssWidth": 600, "gpu": true})).get("gpu").is_none());
    }

    #[test]
    fn fold_needs_a_string_id_and_a_boolean_open() {
        assert_eq!(validate_fold(&json!({"id": "q0", "open": true})), Ok(("q0", true)));
        assert_eq!(validate_fold(&json!({"id": "q0", "open": false})), Ok(("q0", false)));
        assert_eq!(validate_fold(&json!({"open": true})), Err("id must be a string"));
        assert_eq!(validate_fold(&json!({"id": 5, "open": true})), Err("id must be a string"));
        for open in [json!(null), json!("true"), json!(1)] {
            assert_eq!(validate_fold(&json!({"id": "q0", "open": open})), Err("open must be a boolean"));
        }
        assert_eq!(validate_fold(&json!({"id": "q0"})), Err("open must be a boolean"), "missing open is not close");
    }

    #[test]
    fn inlined_image_bytes_do_not_count_against_the_markup_cap() {
        let html = format!("<p>x</p><img src=\"data:image/jpeg;base64,{}\">", "A".repeat(mailvault_render::MAX_HTML_BYTES + 1));
        assert!(validate_open(&json!({"html": html, "cssWidth": 300})).is_ok());
        let huge = format!("<img src=\"data:image/jpeg;base64,{}\">", "A".repeat(mailvault_render::MAX_DOC_BYTES + 1));
        assert_eq!(err(json!({"html": huge, "cssWidth": 300})), "render_too_large");
    }

    #[test]
    fn oversize_html_keeps_its_known_error_code() {
        let big = "a".repeat(mailvault_render::MAX_HTML_BYTES + 1);
        assert_eq!(err(json!({"html": big, "cssWidth": 300})), "render_too_large");
    }
}
