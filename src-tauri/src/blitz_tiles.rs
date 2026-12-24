//! Blitz reader tiles (module `blitz-render`). The shell renders nothing: it
//! forwards `mvrender://…/<docId>/<rev>/<index>` to the daemon's `render.tile`
//! and hands back the PNG bytes. Delete this file and its cfg lines in main.rs
//! to remove the module from the shell.
use base64::Engine;
use tauri::Manager;

/// Concrete `Wry`: `crate::daemon_rpc` is a `#[tauri::command]` over the
/// default-runtime `AppHandle`, so a generic runtime would not type-check.
pub fn register(b: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    b.register_asynchronous_uri_scheme_protocol("mvrender", |ctx, request, responder| {
        let app = ctx.app_handle().clone();
        let window = app.get_webview_window(ctx.webview_label());
        let path = request.uri().path().to_string();
        tauri::async_runtime::spawn(async move {
            let not_found = || tauri::http::Response::builder().status(404).body(Vec::new()).unwrap();
            let Some((doc, _rev, index)) = parse_tile_path(&path) else { return responder.respond(not_found()) };
            let Some(window) = window else { return responder.respond(not_found()) };
            let reply = crate::daemon_rpc(app, window, "render.tile".into(), serde_json::json!({"docId": doc, "index": index})).await;
            let png = reply.ok()
                .and_then(|v| v["png"].as_str().map(str::to_owned))
                .and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok());
            responder.respond(match png {
                Some(bytes) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", "image/png")
                    .header("Cache-Control", "private, max-age=31536000, immutable")
                    .body(bytes)
                    .unwrap(),
                None => not_found(),
            });
        });
    })
}

/// Names a window to the daemon. Labels restart at 1 with the app while a daemon
/// can outlive it, so the name carries this run of the shell.
fn owner(label: &str) -> String {
    static SHELL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    format!("{}:{label}", SHELL.get_or_init(|| uuid::Uuid::new_v4().to_string()))
}

/// `render.open` goes out with the window it is for, whatever the page sent.
pub(crate) fn stamp_owner(label: &str, method: &str, params: &mut serde_json::Value) {
    if method != "render.open" {
        return;
    }
    if let Some(p) = params.as_object_mut() {
        p.insert("owner".into(), owner(label).into());
    }
}

static GONE: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// A destroyed window's page cannot close its render docs any more (one whose open is
/// still in flight never learned the id), so the shell tells the daemon.
pub(crate) fn window_destroyed(label: &str) {
    let owner = owner(label);
    GONE.lock().unwrap_or_else(|p| p.into_inner()).push(owner.clone());
    crate::daemon_channel::notify("render.window_gone", serde_json::json!({ "owner": owner }));
}

/// A notice sent while the channel was down is lost: every one goes again on a reconnect.
pub(crate) fn replay_destroyed_windows() {
    for owner in GONE.lock().unwrap_or_else(|p| p.into_inner()).iter() {
        crate::daemon_channel::notify("render.window_gone", serde_json::json!({ "owner": owner }));
    }
}

/// `convertFileSrc` percent-encodes the slashes; other callers may not.
fn parse_tile_path(path: &str) -> Option<(u64, u32, u32)> {
    let decoded = path.trim_start_matches('/').replace("%2F", "/").replace("%2f", "/");
    let mut it = decoded.split('/');
    let (d, r, i) = (it.next()?, it.next()?, it.next()?);
    if it.next().is_some() {
        return None;
    }
    Some((d.parse().ok()?, r.parse().ok()?, i.parse().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_tile_path_accepts_encoded_and_plain_separators() {
        assert_eq!(parse_tile_path("/7%2F3%2F0"), Some((7, 3, 0)));
        assert_eq!(parse_tile_path("/7/3/12"), Some((7, 3, 12)));
        assert_eq!(parse_tile_path("7%2f3%2f1"), Some((7, 3, 1)));
    }

    #[test]
    fn an_open_names_its_window_and_the_page_cannot_name_another() {
        let mut p = serde_json::json!({"html": "x", "owner": "main"});
        stamp_owner("original-3", "render.open", &mut p);
        assert_eq!(p["owner"], owner("original-3"));
        assert_ne!(owner("original-3"), owner("main"));
        let mut tile = serde_json::json!({"docId": 1});
        stamp_owner("main", "render.tile", &mut tile);
        assert!(tile.get("owner").is_none());
    }

    #[test]
    fn a_destroyed_window_is_told_again_after_a_reconnect() {
        window_destroyed("original-77");
        assert!(GONE.lock().unwrap().contains(&owner("original-77")));
    }

    #[test]
    fn parse_tile_path_rejects_garbage() {
        for p in ["/", "/a/b/c", "/1/2", "/1/2/3/4", "/../../etc", "/1/2/-3"] {
            assert_eq!(parse_tile_path(p), None, "{p}");
        }
    }
}
