//! Webview zoom of every window: the Settings text size as the base, and
//! each window's own step on top (View > Zoom In / Zoom Out / Actual Size on
//! macOS, Ctrl+= / Ctrl+- / Ctrl+0 from the page on Windows and Linux). The
//! shell owns it because the reading pop-out (`open_email_window`) runs no
//! app script. The step math is `mailvault_core::window_zoom`.

use super::*;
use mailvault_core::window_zoom::{WindowZoom, ZoomStep};

#[derive(Default)]
pub(crate) struct ZoomState(std::sync::Mutex<WindowZoom>);

/// Windows whose page zooms its own content (the attachment preview): View >
/// Zoom In / Zoom Out / Actual Size go to that page as a `zoom-capture` event
/// instead of zooming the window (utils/zoomShortcut.js `captureZoomKeys`).
#[derive(Default)]
pub(crate) struct ZoomCapture(std::sync::Mutex<std::collections::HashSet<String>>);

#[tauri::command]
pub(crate) fn set_zoom_capture(window: tauri::WebviewWindow, on: bool) {
    let state = window.state::<ZoomCapture>();
    if let Ok(mut labels) = state.0.lock() {
        if on {
            labels.insert(window.label().to_string());
        } else {
            labels.remove(window.label());
        }
    };
}

fn step_name(step: ZoomStep) -> &'static str {
    match step {
        ZoomStep::In => "in",
        ZoomStep::Out => "out",
        ZoomStep::Reset => "reset",
    }
}

fn set_level(window: &tauri::WebviewWindow, level: f64) {
    if let Err(e) = window.set_zoom(level) {
        warn!("[zoom] {}: {}", window.label(), e);
    }
}

fn levels(app: &tauri::AppHandle, change: impl FnOnce(&mut WindowZoom)) -> Vec<(tauri::WebviewWindow, f64)> {
    let state = app.state::<ZoomState>();
    let Ok(mut zoom) = state.0.lock() else { return Vec::new() };
    change(&mut zoom);
    app.webview_windows().into_values().map(|w| { let level = zoom.level(w.label()); (w, level) }).collect()
}

/// The Settings text size, from every app window once its settings hydrate
/// and on each change (utils/appFont.js). Every window follows it, each
/// keeping its own step.
#[tauri::command]
pub(crate) fn set_text_scale(app: tauri::AppHandle, scale: f64) {
    for (window, level) in levels(&app, |zoom| zoom.set_base(scale)) {
        set_level(&window, level);
    }
}

/// Ctrl+= / Ctrl+- / Ctrl+0 from a page (utils/zoomShortcut.js): the calling window.
#[tauri::command]
pub(crate) fn zoom_window(window: tauri::WebviewWindow, step: String) -> Result<(), String> {
    let step = ZoomStep::parse(&step).ok_or_else(|| format!("unknown zoom step: {step}"))?;
    step_window(&window, step);
    Ok(())
}

fn step_window(window: &tauri::WebviewWindow, step: ZoomStep) {
    let state = window.state::<ZoomState>();
    let level = state.0.lock().map(|mut zoom| zoom.step(window.label(), step));
    if let Ok(level) = level {
        set_level(window, level);
    }
}

/// View > Zoom In / Zoom Out / Actual Size: the key window, whichever it is.
pub(crate) fn step_focused_window(app: &tauri::AppHandle, step: ZoomStep) {
    if let Some(window) = app.webview_windows().into_values().find(|w| w.is_focused().unwrap_or(false)) {
        let captured = window.state::<ZoomCapture>().0.lock().map(|labels| labels.contains(window.label())).unwrap_or(false);
        if captured {
            if let Err(e) = window.emit_to(window.label(), "zoom-capture", step_name(step)) {
                warn!("[zoom] capture {}: {}", window.label(), e);
            }
        } else {
            step_window(&window, step);
        }
    }
}

/// A window the shell opens with no app script (the reading pop-out) starts
/// at the Settings text size; app windows ask for it themselves.
pub(crate) fn open_at_text_scale(window: &tauri::WebviewWindow) {
    let state = window.state::<ZoomState>();
    let level = state.0.lock().map(|zoom| zoom.level(window.label()));
    if let Ok(level) = level {
        set_level(window, level);
    }
}

pub(crate) fn forget_window(window: &tauri::Window) {
    if let Ok(mut labels) = window.state::<ZoomCapture>().0.lock() {
        labels.remove(window.label());
    };
    let state = window.state::<ZoomState>();
    if let Ok(mut zoom) = state.0.lock() {
        zoom.forget(window.label());
    };
}

/// WebDriver runs only: each window's zoom as the shell last set it. The
/// reading pop-out runs no script, so a spec cannot measure it from inside.
#[tauri::command]
pub(crate) fn e2e_zoom_levels(app: tauri::AppHandle) -> std::collections::HashMap<String, f64> {
    #[cfg(feature = "webdriver")]
    {
        let labels: Vec<String> = app.webview_windows().into_keys().collect();
        let state = app.state::<ZoomState>();
        let levels = match state.0.lock() {
            Ok(zoom) => labels.into_iter().map(|label| { let level = zoom.level(&label); (label, level) }).collect(),
            Err(_) => std::collections::HashMap::new(),
        };
        levels
    }
    #[cfg(not(feature = "webdriver"))]
    {
        let _ = app;
        std::collections::HashMap::new()
    }
}
