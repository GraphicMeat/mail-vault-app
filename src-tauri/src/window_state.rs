//! Remembers the main window's size and place across launches.
//!
//! tauri-plugin-window-state writes `.window-state.json` in the app config
//! dir on close and quit, and puts the window back when it is created (only
//! where it still lands on a connected monitor). Pane widths live in the
//! settings store; this is only the window frame.

use tauri::Runtime;
use tauri_plugin_window_state::StateFlags;

/// Only the main window. Pop-outs (email, compose, settings, export) get
/// fresh labels per open, so remembering them would only grow the file.
pub(crate) fn remembers(label: &str) -> bool {
    label == "main"
}

/// Size, place, maximized and full screen. Not VISIBLE: quitting while the
/// main window sits hidden in the tray would bring the next launch up with
/// no window. Not DECORATIONS: the overlay title bar is fixed by config.
pub(crate) fn flags() -> StateFlags {
    StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN
}

pub(crate) fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri_plugin_window_state::Builder::default()
        .with_state_flags(flags())
        .with_filter(remembers)
        .build()
}

/// Whether a saved state file holds the main window.
#[cfg(any(windows, test))]
pub(crate) fn saved_has_main(json: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(json)
        .is_ok_and(|v| v.get("main").is_some_and(|m| m.is_object()))
}

/// True when this launch put the main window back where the user left it,
/// so first-run sizing must not override it.
#[cfg(windows)]
pub(crate) fn main_restored<R: Runtime>(app: &impl tauri::Manager<R>) -> bool {
    app.path()
        .app_config_dir()
        .ok()
        .and_then(|dir| std::fs::read_to_string(dir.join(tauri_plugin_window_state::DEFAULT_FILENAME)).ok())
        .is_some_and(|json| saved_has_main(&json))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_only_the_main_window() {
        assert!(remembers("main"));
        for label in ["email-popup-3", "compose-abc-1", "settings-2", "export-4", "original-1"] {
            assert!(!remembers(label), "{label} must not be remembered");
        }
    }

    #[test]
    fn restores_frame_but_never_visibility_or_decorations() {
        let f = flags();
        assert!(f.contains(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN));
        assert!(!f.contains(StateFlags::VISIBLE), "a quit from the tray would relaunch with no window");
        assert!(!f.contains(StateFlags::DECORATIONS));
    }

    #[test]
    fn saved_state_with_main_counts_as_restored() {
        let json = r#"{"main":{"width":1500,"height":900,"x":10,"y":20,"prev_x":10,"prev_y":20,"maximized":false,"visible":true,"decorated":true,"fullscreen":false}}"#;
        assert!(saved_has_main(json));
        assert!(!saved_has_main(r#"{"compose-1-1":{}}"#));
        assert!(!saved_has_main("not json"));
        assert!(!saved_has_main("{}"));
    }
}
