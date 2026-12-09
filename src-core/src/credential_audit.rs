//! Audit of credential-store reads (passwords, OAuth tokens, the AI key,
//! OpenPGP keys) that stays small: every read is counted, but each kind of
//! read (the same item, purpose and outcome) is written out once per window.
//! Later repeats in the window are summed into one summary line, written when
//! the next read after the window arrives or when `flush` is called.
//!
//! The background service reads the account store on every mail connection,
//! hundreds of thousands of times a day; one line per read made the log the
//! largest file the app wrote.
//!
//! With Verbose logs on, every read is written out (`lines`).
//!
//! Lines name the item, why it was read and the outcome, never a value or an
//! entry's key. Callers pass that text as `what` and log the returned lines.

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long repeats of one kind of read are summed before a summary line.
pub const WINDOW: Duration = Duration::from_secs(15 * 60);

/// The prefix every audit line carries, so `grep "[keychain] audit:"` finds them.
pub const PREFIX: &str = "[keychain] audit:";

struct State {
    /// When the current window opened; `None` while nothing is counted.
    since: Option<Instant>,
    /// Repeats per kind of read since its first line in this window.
    repeats: BTreeMap<String, u64>,
}

/// One process's tally. Keep one in a `static` per process.
pub struct Tally {
    state: Mutex<State>,
}

impl Default for Tally {
    fn default() -> Self {
        Self::new()
    }
}

impl Tally {
    pub const fn new() -> Self {
        Self { state: Mutex::new(State { since: None, repeats: BTreeMap::new() }) }
    }

    /// Count one read described by `what` and answer the lines to log now: the
    /// summaries of a window that has ended, then `what` itself if it is the
    /// first of its kind in the window. A repeat inside the window answers
    /// nothing.
    pub fn record(&self, what: &str, now: Instant) -> Vec<String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut lines = match state.since {
            Some(since) if now.saturating_duration_since(since) >= WINDOW => take_summaries(&mut state, now),
            _ => Vec::new(),
        };
        if let Some(count) = state.repeats.get_mut(what) {
            *count += 1;
        } else {
            state.repeats.insert(what.to_string(), 0);
            state.since.get_or_insert(now);
            lines.push(format!("{PREFIX} {what}"));
        }
        lines
    }

    /// The summaries of everything counted so far, closing the window (for
    /// shutdown, so the last window's repeats are not lost).
    pub fn flush(&self, now: Instant) -> Vec<String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        take_summaries(&mut state, now)
    }
}

/// The lines to log for one read now: as `record` answers them for Standard
/// logs; with Verbose logs on (Settings > Diagnostics > Logs) every read,
/// nothing summed.
pub fn lines(tally: &Tally, what: &str, verbose: bool) -> Vec<String> {
    if verbose {
        vec![format!("{PREFIX} {what}")]
    } else {
        tally.record(what, Instant::now())
    }
}

fn take_summaries(state: &mut State, now: Instant) -> Vec<String> {
    let minutes = state
        .since
        .map_or(0, |since| now.saturating_duration_since(since).as_secs().div_ceil(60));
    let lines = state
        .repeats
        .iter()
        .filter(|(_, count)| **count > 0)
        .map(|(what, count)| {
            let times = if *count == 1 { "time" } else { "times" };
            format!("{PREFIX} {what}: {count} more {times} in the last {minutes} min")
        })
        .collect();
    state.repeats.clear();
    state.since = None;
    lines
}

/// Outcome word for a read that answers `Result<Option<_>, _>`.
pub fn outcome<T, E>(read: &Result<Option<T>, E>) -> &'static str {
    match read {
        Ok(Some(_)) => "found",
        Ok(None) => "empty",
        Err(_) => "refused",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const READ: &str = "credential store read by the daemon, 18 entries";

    #[test]
    fn the_first_read_of_a_kind_is_logged_and_repeats_are_not() {
        let tally = Tally::new();
        let t0 = Instant::now();
        assert_eq!(tally.record(READ, t0), vec![format!("{PREFIX} {READ}")]);
        for i in 1..1000 {
            assert!(tally.record(READ, t0 + Duration::from_millis(i)).is_empty());
        }
    }

    #[test]
    fn a_read_after_the_window_logs_the_repeats_then_itself() {
        let tally = Tally::new();
        let t0 = Instant::now();
        tally.record(READ, t0);
        for _ in 0..41 {
            tally.record(READ, t0 + Duration::from_secs(60));
        }
        let later = t0 + WINDOW + Duration::from_secs(1);
        assert_eq!(
            tally.record(READ, later),
            vec![
                format!("{PREFIX} {READ}: 41 more times in the last 16 min"),
                format!("{PREFIX} {READ}"),
            ]
        );
        assert!(tally.record(READ, later + Duration::from_secs(1)).is_empty());
    }

    #[test]
    fn each_kind_of_read_is_counted_on_its_own() {
        let tally = Tally::new();
        let t0 = Instant::now();
        let refused = "credential store read by the daemon, refused";
        assert_eq!(tally.record(READ, t0).len(), 1);
        assert_eq!(tally.record(refused, t0), vec![format!("{PREFIX} {refused}")]);
        tally.record(READ, t0);
        assert_eq!(
            tally.flush(t0 + Duration::from_secs(90)),
            vec![format!("{PREFIX} {READ}: 1 more time in the last 2 min")]
        );
    }

    #[test]
    fn a_kind_read_once_has_no_summary_and_flush_closes_the_window() {
        let tally = Tally::new();
        let t0 = Instant::now();
        tally.record(READ, t0);
        assert!(tally.flush(t0 + WINDOW).is_empty());
        assert_eq!(tally.record(READ, t0 + WINDOW).len(), 1, "a new window logs the kind again");
    }

    #[test]
    fn outcome_words() {
        assert_eq!(outcome::<u8, ()>(&Ok(Some(1))), "found");
        assert_eq!(outcome::<u8, ()>(&Ok(None)), "empty");
        assert_eq!(outcome::<u8, ()>(&Err(())), "refused");
    }
}
