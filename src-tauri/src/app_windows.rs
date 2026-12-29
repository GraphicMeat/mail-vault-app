//! Extra windows (email, compose, auxiliary) and the main window show/hide helpers.

use super::*;
use mailvault_core::popup_window::Navigation;

// ==========================================
// Open email in a new window
// ==========================================

pub(crate) static WINDOW_COUNTER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// A link of a mail window, in the system's browser or mail app.
#[allow(deprecated)]
fn open_link(app: &tauri::AppHandle, url: &tauri::Url) {
    use tauri_plugin_shell::ShellExt;
    if app.shell().open(url.as_str(), None::<tauri_plugin_shell::open::Program>).is_err() {
        warn!("a link of a mail window did not open");
    }
}

#[tauri::command]
pub(crate) async fn open_email_window(app: tauri::AppHandle, html: String, title: String) -> Result<(), String> {
    use tauri::webview::WebviewWindowBuilder;
    use tauri::WebviewUrl;

    let n = WINDOW_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let label = format!("email-popup-{}", n);

    // Write HTML to a temp file — eval on about:blank fails on macOS WKWebView
    let cache_dir = mailvault_core::paths::app_data_dir()
        .map_err(|e| e.to_string())?
        .join("popup_cache");
    fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    let file_name = format!("email-popup-{}.html", n);
    let html_file = cache_dir.join(&file_name);
    fs::write(&html_file, &html).map_err(|e| e.to_string())?;

    let builder = WebviewWindowBuilder::new(
        &app,
        &label,
        WebviewUrl::External(
            format!("file://{}", html_file.to_string_lossy())
                .parse()
                .map_err(|e| format!("open_email_window: invalid URL: {}", e))?,
        ),
    )
    .title(&title)
    .inner_size(800.0, 600.0)
    .center();
    let (links, windows) = (app.clone(), app.clone());
    let builder = builder
        .on_navigation(move |url| {
            let to = mailvault_core::popup_window::navigation(url, &file_name);
            if to == Navigation::HandOut {
                open_link(&links, url);
            }
            to == Navigation::Stay
        })
        .on_new_window(move |url, _| {
            if mailvault_core::popup_window::navigation(&url, "") == Navigation::HandOut {
                open_link(&windows, &url);
            }
            tauri::webview::NewWindowResponse::Deny
        });
    // No app script runs here, so the page cannot catch Ctrl+= itself: WebView2's
    // own zoom keys stand in on Windows. macOS uses View > Zoom In / Zoom Out.
    #[cfg(windows)]
    let builder = builder.zoom_hotkeys_enabled(true);
    let window = builder.build().map_err(|e| e.to_string())?;
    zoom::open_at_text_scale(&window);
    // The mail, maybe decrypted, is on disk in the clear only while its window is open.
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let _ = fs::remove_file(&html_file);
        }
    });

    info!("Opened email in new window: {}", label);
    Ok(())
}

/// Pop-out app windows (compose, settings, original, export) follow the main
/// window's frame (tauri.conf.json): on macOS the traffic lights float over
/// the page's own header, whose `data-window-titlebar` padding makes room for
/// them; on Windows WindowCaption draws the title bar. AppKit draws the lights
/// from `light_y - 9` to `light_y + 5`, so a header row of height H takes
/// `light_y = H / 2 + 2`. Linux keeps its native frame, like the main window.
/// The title stays set: it still names the window in the Window menu, Mission
/// Control and the taskbar.
fn frameless_window<'a, R: tauri::Runtime, M: tauri::Manager<R>>(
    builder: tauri::webview::WebviewWindowBuilder<'a, R, M>,
    light_y: f64,
) -> tauri::webview::WebviewWindowBuilder<'a, R, M> {
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, light_y));
    #[cfg(windows)]
    let builder = builder.decorations(false);
    let _ = light_y;
    builder
}

/// WebDriver runs only: puts this window in the system's dark look, or back in
/// the system's own, so a mail's `prefers-color-scheme` can be tested on a
/// computer set to light.
#[tauri::command]
pub(crate) fn e2e_system_dark(window: tauri::WebviewWindow, dark: bool) -> Result<(), String> {
    #[cfg(feature = "webdriver")]
    return window.set_theme(dark.then_some(tauri::Theme::Dark)).map_err(|error| error.to_string());
    #[cfg(not(feature = "webdriver"))]
    {
        let _ = (window, dark);
        Ok(())
    }
}

/// macOS puts the traffic lights back at their default place when a window's
/// title changes, and the webview's views move them again only when they draw
/// (a resize did it). Called after a title is set (utils/setWindowTitle.js).
#[tauri::command]
pub(crate) fn redraw_titlebar(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let target = window.clone();
        window
            .run_on_main_thread(move || {
                use objc2::msg_send;
                use objc2::runtime::AnyObject;
                let Ok(ns_window) = target.ns_window() else { return };
                let ns_window = ns_window.cast::<AnyObject>();
                // SAFETY: the window is alive (`target` holds it) and this is the main thread.
                unsafe {
                    let content: *mut AnyObject = msg_send![ns_window, contentView];
                    let views: *mut AnyObject = msg_send![content, subviews];
                    let count: usize = msg_send![views, count];
                    let _: () = msg_send![content, setNeedsDisplay: true];
                    for i in 0..count {
                        let view: *mut AnyObject = msg_send![views, objectAtIndex: i];
                        let _: () = msg_send![view, setNeedsDisplay: true];
                    }
                }
            })
            .map_err(|e| e.to_string())?;
    }
    let _ = window;
    Ok(())
}

// Compose is application UI, not untrusted email HTML. It gets its own
// webview so native resize and close behaviour remain owned by the platform.
#[tauri::command]
pub(crate) async fn open_compose_window(
    app: tauri::AppHandle,
    compose_id: String,
    token: String,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<String, String> {
    use tauri::webview::WebviewWindowBuilder;
    use tauri::WebviewUrl;

    const MIN_SIZE: f64 = 200.0;

    let compose_id: u64 = compose_id.parse().map_err(|_| "Invalid compose window id")?;
    if token.len() > 128 || !token.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Invalid compose window token".into());
    }
    let n = WINDOW_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let label = format!("compose-{}-{}", compose_id, n);
    // Compose ids are generated by the main UI as integers. Keep the URL on
    // the app origin; the value is only a bridge routing key.
    let url = format!("app.html?compose={}&token={}", compose_id, token);
    // The caller passes the size the user last resized a compose window to
    // (App.jsx, from the composeSize setting); a fresh install gets the old
    // default. Clamped to the floor every compose surface shares, and to the
    // primary monitor's own size, so a size saved on a bigger display never
    // reopens off-screen or larger than the screen it is opening on.
    let mut w = width.unwrap_or(900.0).max(MIN_SIZE);
    let mut h = height.unwrap_or(680.0).max(MIN_SIZE);
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let size = monitor.size();
        let scale = monitor.scale_factor();
        let avail_w = (size.width as f64 / scale).max(MIN_SIZE);
        let avail_h = (size.height as f64 / scale).max(MIN_SIZE);
        w = w.min(avail_w);
        h = h.min(avail_h);
    }
    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title(native_text(&app, "win_new_message", "New Message"))
        .inner_size(w, h)
        .min_inner_size(MIN_SIZE, MIN_SIZE)
        .resizable(true);
    // The lights centre on the compose header row (about 56px).
    frameless_window(builder, 30.0)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(label)
}

/// An auxiliary window's opening frame, in logical px.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct AuxFrame {
    pub width: f64,
    pub height: f64,
    pub min_width: f64,
    pub min_height: f64,
    pub light_y: f64,
}

/// The frame an auxiliary window opens at. Settings reopens at `saved`, the
/// size it was last left at (App.jsx, from the settingsWindowSize setting),
/// held to its floor and to `screen`, the primary monitor's size, so a size
/// saved on a bigger display never opens larger than this one. The floor wins
/// over a screen smaller than it. The other kinds open at their own size.
pub(crate) fn aux_frame(kind: &str, saved: Option<(f64, f64)>, screen: Option<(f64, f64)>) -> AuxFrame {
    // light_y centres the traffic lights on each window's header row: the
    // Settings sidebar heading (72px), the Export header (20px inset), the
    // Original top bar (56px). The export window is a workbench: a preview
    // beside its options.
    let (width, height, min_width, min_height, light_y) = match kind {
        "settings" => (1080.0, 760.0, 720.0, 420.0, 38.0),
        "export" => (1200.0, 820.0, 760.0, 560.0, 36.0),
        _ => (700.0, 680.0, 520.0, 420.0, 30.0),
    };
    let (width, height) = match saved {
        Some((w, h)) if kind == "settings" && w.is_finite() && h.is_finite() => {
            let (max_w, max_h) = screen.unwrap_or((f64::INFINITY, f64::INFINITY));
            (w.min(max_w).max(min_width), h.min(max_h).max(min_height))
        }
        _ => (width, height),
    };
    AuxFrame { width, height, min_width, min_height, light_y }
}

#[tauri::command]
pub(crate) async fn open_auxiliary_window(
    app: tauri::AppHandle,
    kind: String,
    token: String,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<String, String> {
    use tauri::webview::WebviewWindowBuilder;
    use tauri::WebviewUrl;

    if !matches!(kind.as_str(), "original" | "settings" | "export")
        || token.len() > 128
        || !token.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Invalid auxiliary window request".into());
    }
    let n = WINDOW_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let label = format!("{}-{}", kind, n);
    let url = format!("app.html?{}={}", kind, token);
    let title = match kind.as_str() {
        "settings" => native_text(&app, "win_settings", "Settings"),
        "export" => native_text(&app, "win_export_message", "Export message"),
        _ => native_text(&app, "win_original_message", "Original Message"),
    };
    let screen = app.primary_monitor().ok().flatten().map(|monitor| {
        let scale = monitor.scale_factor();
        (monitor.size().width as f64 / scale, monitor.size().height as f64 / scale)
    });
    let saved = width.zip(height);
    let frame = aux_frame(&kind, saved, screen);
    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title(title)
        .inner_size(frame.width, frame.height)
        .min_inner_size(frame.min_width, frame.min_height)
        .resizable(true);
    frameless_window(builder, frame.light_y)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(label)
}

/// Whether the page inside the main window may render.
///
/// On Windows hiding (to the tray) or minimizing the main window only changes
/// the HWND: the WebView2 controller is never told, so the page stays
/// `visibilityState: "visible"`, `requestAnimationFrame` keeps running at the
/// display rate and timers stay unthrottled for as long as nobody can see it
/// (measured 2026-09-26: ~0.5 core renderer plus ~0.5 core GPU process, all
/// day in the tray). `Webview::show`/`hide` are what call
/// `ICoreWebView2Controller::put_IsVisible`. macOS needs nothing: WKWebView
/// follows its window's occlusion by itself.
#[cfg(windows)]
pub(crate) fn set_main_webview_visible(window: &tauri::WebviewWindow, visible: bool) {
    let webview = AsRef::<tauri::Webview>::as_ref(window);
    let _ = if visible { webview.show() } else { webview.hide() };
}

/// Hides the main window to the tray. Every hide and show of the main window
/// goes through this pair, so the window and its page never disagree.
pub(crate) fn hide_main_window(window: &tauri::WebviewWindow) {
    let _ = window.hide();
    #[cfg(windows)]
    set_main_webview_visible(window, false);
}

/// Clamps the main window to 90% of its monitor's work area (the screen
/// minus the taskbar) and re-centers it; a window that already fits is left
/// alone.
#[cfg(windows)]
pub(crate) fn fit_main_window_to_work_area(window: &tauri::WebviewWindow) {
    let monitor = window.current_monitor().ok().flatten();
    let Some(monitor) = monitor.or_else(|| window.primary_monitor().ok().flatten()) else {
        return;
    };
    let Ok(size) = window.inner_size() else { return };
    let scale = monitor.scale_factor();
    let area = monitor.work_area().size;
    let size = size.to_logical::<f64>(scale);
    let max_w = area.width as f64 / scale * 0.9;
    let max_h = area.height as f64 / scale * 0.9;
    if size.width <= max_w && size.height <= max_h {
        return;
    }
    let _ = window.set_size(tauri::LogicalSize::new(size.width.min(max_w), size.height.min(max_h)));
    let _ = window.center();
}

/// Brings the main window back from the tray, a minimize, or behind others.
pub(crate) fn show_main_window(window: &tauri::WebviewWindow) {
    #[cfg(windows)]
    set_main_webview_visible(window, true);
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

pub(crate) fn setup_main_window(app: &mut tauri::App) {
    // tauri.windows.conf.json opens at 1100x600 logical, which fits a
    // 1920x1080 screen at the 150% scaling Windows picks for most
    // 1080p panels. At higher scaling that is still taller than the
    // work area, so shrink it to fit above the taskbar and re-center.
    // A size the user left the window at is theirs to keep.
    #[cfg(windows)]
    if !crate::window_state::main_restored(&*app) {
        if let Some(window) = app.get_webview_window("main") {
            fit_main_window_to_work_area(&window);
        }
    }

    // WebKitGTK's checker is off until it is switched on, and it needs a
    // dictionary on disk to say anything. Everywhere else the OS checks
    // spelling; this is a no-op there.
    if let Some(window) = app.get_webview_window("main") {
        spellcheck::enable_for_window(&window);
    }
}

pub(crate) fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if matches!(event, tauri::WindowEvent::Destroyed) {
        backup::retire_surface(window.label());
        zoom::forget_window(window);
        #[cfg(feature = "blitz-render")]
        crate::blitz_tiles::window_destroyed(window.label());
    }
    // Paths from the latest native drop are the only ones the
    // webview may read back through read_dropped_files.
    if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
        window.state::<dropped_files::DroppedPaths>().remember(paths);
    }
    // Minimize and restore (taskbar, Win+D, Win+M) arrive only as a
    // resize: the page follows the window, see set_main_webview_visible.
    #[cfg(windows)]
    if let (tauri::WindowEvent::Resized(_), "main") = (event, window.label()) {
        if let Some(main) = window.app_handle().get_webview_window("main") {
            let seen = main.is_visible().unwrap_or(true) && !main.is_minimized().unwrap_or(false);
            set_main_webview_visible(&main, seen);
        }
    }
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        // Only the main window; popup windows close normally. macOS
        // keeps the app running (Cmd+Q and the Dock quit). Windows and
        // Linux quit, like other mail clients, unless the user kept the
        // tray - through `exit`, the tray Quit's path, so RunEvent::Exit
        // still cleans up.
        if window.label() == "main" {
            api.prevent_close();
            if cfg!(target_os = "macos") || close_to_tray() {
                info!("Main window close requested, hiding to tray");
                if let Some(main) = window.app_handle().get_webview_window("main") {
                    hide_main_window(&main);
                }
            } else {
                info!("Main window close requested, quitting");
                window.app_handle().exit(0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_window_floor_is_720_by_420() {
        let frame = aux_frame("settings", None, None);
        assert_eq!((frame.width, frame.height), (1080.0, 760.0));
        assert_eq!((frame.min_width, frame.min_height), (720.0, 420.0));
    }

    #[test]
    fn settings_window_reopens_at_the_size_it_was_left_at() {
        let frame = aux_frame("settings", Some((900.0, 500.0)), Some((1920.0, 1080.0)));
        assert_eq!((frame.width, frame.height), (900.0, 500.0));
    }

    #[test]
    fn a_saved_settings_size_is_held_to_the_floor_and_the_screen() {
        let small = aux_frame("settings", Some((300.0, 200.0)), None);
        assert_eq!((small.width, small.height), (720.0, 420.0));
        let big = aux_frame("settings", Some((3000.0, 2000.0)), Some((1440.0, 900.0)));
        assert_eq!((big.width, big.height), (1440.0, 900.0));
        // A screen smaller than the floor still gets the floor.
        let tiny = aux_frame("settings", Some((900.0, 600.0)), Some((640.0, 400.0)));
        assert_eq!((tiny.width, tiny.height), (720.0, 420.0));
        let nan = aux_frame("settings", Some((f64::NAN, 500.0)), None);
        assert_eq!((nan.width, nan.height), (1080.0, 760.0));
    }

    #[test]
    fn other_windows_keep_their_own_frames() {
        let export = aux_frame("export", Some((900.0, 500.0)), None);
        assert_eq!((export.width, export.height, export.min_width, export.min_height), (1200.0, 820.0, 760.0, 560.0));
        let original = aux_frame("original", Some((900.0, 500.0)), None);
        assert_eq!((original.width, original.height, original.min_width, original.min_height), (700.0, 680.0, 520.0, 420.0));
    }
}
