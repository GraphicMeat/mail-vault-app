//! Per-window zoom: View > Zoom In / Zoom Out / Actual Size (Cmd or Ctrl
//! with =, - and 0). Each window keeps its own step on top of the Settings
//! text size, so zooming a pop-out leaves the main window as it was.
//! The shell (src-tauri/src/zoom.rs) holds one of these and applies
//! `level` to the webview; nothing here is persisted.

use std::collections::HashMap;

/// A window's own zoom steps, relative to the Settings text size.
pub const FACTORS: [f64; 13] = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ZoomStep {
    In,
    Out,
    Reset,
}

impl ZoomStep {
    pub fn parse(step: &str) -> Option<Self> {
        match step {
            "in" => Some(Self::In),
            "out" => Some(Self::Out),
            "reset" => Some(Self::Reset),
            _ => None,
        }
    }
}

#[derive(Debug)]
pub struct WindowZoom {
    base: f64,
    factors: HashMap<String, f64>,
}

impl Default for WindowZoom {
    fn default() -> Self {
        Self { base: 1.0, factors: HashMap::new() }
    }
}

impl WindowZoom {
    /// The Settings text size every window starts from.
    pub fn base(&self) -> f64 {
        self.base
    }

    pub fn set_base(&mut self, base: f64) {
        if base.is_finite() && base > 0.0 {
            self.base = base;
        }
    }

    /// What the window's webview should be zoomed to.
    pub fn level(&self, label: &str) -> f64 {
        self.base * self.factors.get(label).copied().unwrap_or(1.0)
    }

    /// Moves the window one step and returns its new level.
    pub fn step(&mut self, label: &str, step: ZoomStep) -> f64 {
        let current = self.factors.get(label).copied().unwrap_or(1.0);
        const EPS: f64 = 1e-6;
        let next = match step {
            ZoomStep::In => FACTORS.iter().copied().find(|f| *f > current + EPS).unwrap_or(FACTORS[FACTORS.len() - 1]),
            ZoomStep::Out => FACTORS.iter().copied().rev().find(|f| *f < current - EPS).unwrap_or(FACTORS[0]),
            ZoomStep::Reset => 1.0,
        };
        if next == 1.0 {
            self.factors.remove(label);
        } else {
            self.factors.insert(label.to_string(), next);
        }
        self.level(label)
    }

    /// A closed window's step goes with it.
    pub fn forget(&mut self, label: &str) {
        self.factors.remove(label);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    #[test]
    fn a_new_window_sits_at_the_settings_text_size() {
        let mut zoom = WindowZoom::default();
        assert!(close(zoom.level("main"), 1.0));
        zoom.set_base(1.25);
        assert!(close(zoom.level("email-popup-3"), 1.25));
    }

    #[test]
    fn zoom_in_and_out_walk_the_steps_of_one_window_only() {
        let mut zoom = WindowZoom::default();
        assert!(close(zoom.step("compose-a-1", ZoomStep::In), 1.1));
        assert!(close(zoom.step("compose-a-1", ZoomStep::In), 1.25));
        assert!(close(zoom.level("main"), 1.0));
        assert!(close(zoom.step("main", ZoomStep::Out), 0.9));
        assert!(close(zoom.step("compose-a-1", ZoomStep::Out), 1.1));
    }

    #[test]
    fn a_window_step_rides_on_the_settings_text_size() {
        let mut zoom = WindowZoom::default();
        zoom.step("email-popup-0", ZoomStep::In);
        zoom.set_base(1.5);
        assert!(close(zoom.level("email-popup-0"), 1.5 * 1.1));
        assert!(close(zoom.level("main"), 1.5));
    }

    #[test]
    fn actual_size_returns_to_the_settings_text_size() {
        let mut zoom = WindowZoom::default();
        zoom.set_base(1.25);
        zoom.step("main", ZoomStep::In);
        zoom.step("main", ZoomStep::In);
        assert!(close(zoom.step("main", ZoomStep::Reset), 1.25));
    }

    #[test]
    fn the_steps_stop_at_both_ends() {
        let mut zoom = WindowZoom::default();
        for _ in 0..30 {
            zoom.step("main", ZoomStep::In);
        }
        assert!(close(zoom.level("main"), 3.0));
        for _ in 0..30 {
            zoom.step("main", ZoomStep::Out);
        }
        assert!(close(zoom.level("main"), 0.5));
    }

    #[test]
    fn a_closed_window_forgets_its_step() {
        let mut zoom = WindowZoom::default();
        assert!(close(zoom.step("compose-a-1", ZoomStep::In), 1.1));
        zoom.forget("compose-a-1");
        assert!(close(zoom.level("compose-a-1"), 1.0));
    }

    #[test]
    fn a_bad_text_size_is_ignored() {
        let mut zoom = WindowZoom::default();
        zoom.set_base(1.25);
        zoom.set_base(f64::NAN);
        zoom.set_base(0.0);
        zoom.set_base(-1.0);
        assert!(close(zoom.base(), 1.25));
    }

    #[test]
    fn steps_parse_from_their_names() {
        assert_eq!(ZoomStep::parse("in"), Some(ZoomStep::In));
        assert_eq!(ZoomStep::parse("out"), Some(ZoomStep::Out));
        assert_eq!(ZoomStep::parse("reset"), Some(ZoomStep::Reset));
        assert_eq!(ZoomStep::parse("sideways"), None);
    }
}
