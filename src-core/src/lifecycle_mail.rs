//! In-app lifecycle messages: short notes from MailVault, delivered into the
//! inbox view on this computer, about the user's own Premium state.
//!
//! Nothing here sends anything. MailVault has no account and no address for a
//! free user, so the messages are written and shown locally; the same four
//! kinds can later become real email from the billing server. The daemon asks
//! `evaluate` on launch, on focus and after a billing refresh (`lifecycle.sync`),
//! the app only renders the rows it answers.
//!
//! A kind is due when:
//!   * `trial-ending`: the trial ends within two days (once per trial end).
//!   * `checkout-left`: a checkout was opened a day to a week ago and no plan
//!     came of it (once per attempt).
//!   * `plan-ended`: a plan ended a day to a month ago and Premium is off.
//!   * `free-nudge`: the user finished onboarding, is free, not signed in to
//!     billing, never opened a checkout, and four days have passed since the daemon first saw that
//!     (once ever).
//!   * `tip` (`tip:<n>`, a daily tip): tips are on, the first account was added
//!     (`tipsStartedAt`), `n` is one more than the tips already delivered, the
//!     app has `n` tips ready, and `n` days have passed since the start (tip 1
//!     the day after the first account). `Store::reset_tips` forgets the
//!     delivered tips, so with a new start they come again from tip 1.
//!
//! At most one message is delivered per call, and never within a day of the
//! last one of any kind (but tip 1 right after `reset_tips` comes at once), so a user who returns after a month gets one note, not
//! four. A billing note due the same day as a tip goes first; the tip follows
//! the next day. Two switches: billing notes (`billingNotes`, else
//! `lifecycleMessages`) and tips (`tips`); a switched-off kind is neither
//! delivered nor listed.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

use crate::clock::DAY_MS;

pub const TRIAL_ENDING: &str = "trial-ending";
pub const CHECKOUT_LEFT: &str = "checkout-left";
pub const PLAN_ENDED: &str = "plan-ended";
pub const FREE_NUDGE: &str = "free-nudge";
pub const TIP: &str = "tip";

/// Every kind `evaluate` can deliver (the app maps each to catalog keys).
pub const KINDS: [&str; 5] = [TRIAL_ENDING, CHECKOUT_LEFT, PLAN_ENDED, FREE_NUDGE, TIP];

const TRIAL_WARNING_MS: i64 = 2 * DAY_MS;
const CHECKOUT_WAIT_MS: i64 = DAY_MS;
const CHECKOUT_STALE_MS: i64 = 7 * DAY_MS;
const ENDED_WAIT_MS: i64 = DAY_MS;
const ENDED_STALE_MS: i64 = 30 * DAY_MS;
const FREE_WAIT_MS: i64 = 4 * DAY_MS;
const MIN_GAP_MS: i64 = DAY_MS;

/// A time as the app or the billing server writes it: epoch milliseconds or
/// seconds, an RFC 3339 string, or a naive `YYYY-MM-DD HH:MM:SS` in UTC (what a
/// database column prints). Anything else is absent.
fn parse_time_ms(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        // Below 1e11 it is seconds (year 5138), above it milliseconds (1973).
        return Some(if n.abs() < 100_000_000_000 { n * 1000 } else { n });
    }
    let s = v.as_str()?.trim();
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(dt.timestamp_millis());
    }
    ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f"]
        .iter()
        .find_map(|f| chrono::NaiveDateTime::parse_from_str(s, f).ok())
        .map(|n| n.and_utc().timestamp_millis())
}

/// What the decision reads, taken from the app's persisted settings state.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Inputs {
    /// The notes about Premium (every kind but `tip`) are on.
    pub billing_notes: bool,
    pub onboarding_complete: bool,
    pub premium_access: bool,
    pub has_subscription: bool,
    pub status: Option<String>,
    pub period_end_ms: Option<i64>,
    pub checkout_started_ms: Option<i64>,
    /// The user is signed in to billing (`signedIn`, the app's billing email).
    pub signed_in: bool,
    /// Daily tips are on: a new install that has not stopped them or done the quiz.
    pub tips: bool,
    /// When the first account was added; no tip before it.
    pub tips_started_ms: Option<i64>,
    /// How many tips, from tip 1, the app has ready to show.
    pub tips_ready: u32,
}

impl Inputs {
    /// The settings `state` as the app sends it (`billingNotes`,
    /// `lifecycleMessages`, `onboardingComplete`, `lifecycleCheckoutAt`,
    /// `billingProfile`, `tips`, `tipsStartedAt`, `tipsReady`). A missing or
    /// mistyped field reads as absent. Billing notes are on unless
    /// `billingNotes` (or, from an app that does not send it,
    /// `lifecycleMessages`) is `false`; tips are off unless `tips` is `true`.
    pub fn from_state(state: &Value) -> Inputs {
        let profile = state.get("billingProfile").filter(|p| p.is_object());
        let flag = |v: Option<&Value>| v.and_then(Value::as_bool).unwrap_or(false);
        Inputs {
            billing_notes: state
                .get("billingNotes")
                .and_then(Value::as_bool)
                .unwrap_or(state.get("lifecycleMessages").and_then(Value::as_bool) != Some(false)),
            onboarding_complete: flag(state.get("onboardingComplete")),
            premium_access: flag(profile.and_then(|p| p.get("premiumAccess"))),
            has_subscription: flag(profile.and_then(|p| p.get("hasSubscription"))),
            status: profile.and_then(|p| p.get("status")).and_then(Value::as_str).map(str::to_owned),
            period_end_ms: profile.and_then(|p| p.get("currentPeriodEnd")).and_then(parse_time_ms),
            checkout_started_ms: state.get("lifecycleCheckoutAt").and_then(parse_time_ms),
            signed_in: flag(state.get("signedIn")),
            tips: state.get("tips").and_then(Value::as_bool) == Some(true),
            tips_started_ms: state.get("tipsStartedAt").and_then(parse_time_ms),
            tips_ready: state.get("tipsReady").and_then(Value::as_u64).map_or(0, |n| u32::try_from(n).unwrap_or(u32::MAX)),
        }
    }
}

/// One delivered message. `id` is stable per occasion (`trial-ending:<day>`),
/// which is what keeps a kind from being delivered twice for the same one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub kind: String,
    pub at_ms: i64,
    #[serde(default)]
    pub seen: bool,
    #[serde(default)]
    pub dismissed: bool,
    /// Picked in Settings > Help > Lessons (`Store::deliver_tip`), not delivered by the day: listed
    /// while the tips are off too, and it neither sets the daily pace nor holds the one-a-day gap.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub picked: bool,
}

impl Row {
    /// The number of a lesson's row (`tip:<n>`, from 1); None for another kind.
    pub fn tip_number(&self) -> Option<u32> {
        let n = self.id.strip_prefix(TIP)?.strip_prefix(':')?.parse().ok()?;
        (self.kind == TIP && n > 0).then_some(n)
    }
}

/// What the daemon remembers between calls (`<app_dir>/lifecycle.json`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Store {
    /// When the daemon first saw a finished onboarding with no subscription.
    #[serde(default)]
    pub free_since_ms: Option<i64>,
    #[serde(default)]
    pub rows: Vec<Row>,
    /// "Start the lessons again" was asked and tip 1 has not come since: it comes on the next
    /// call, even within a day of another note.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tips_restarted: bool,
}

impl Store {
    pub fn path(app_dir: &Path) -> PathBuf {
        app_dir.join("lifecycle.json")
    }

    /// A missing or unreadable file is an empty store: the worst case is one
    /// message delivered again, never a failed launch.
    pub fn load(app_dir: &Path) -> Store {
        std::fs::read(Self::path(app_dir))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, app_dir: &Path) -> std::io::Result<()> {
        let bytes = serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?;
        crate::fsx::write_atomic(&Self::path(app_dir), &bytes)
    }

    /// The rows the app shows, newest first. Dismissed ones are kept (so the
    /// occasion is not delivered again) but never listed.
    pub fn visible(&self) -> Vec<Row> {
        let mut rows: Vec<Row> = self.rows.iter().filter(|r| !r.dismissed).cloned().collect();
        rows.sort_by(|a, b| b.at_ms.cmp(&a.at_ms));
        rows
    }

    /// The rows to list for these facts: tips only while tips are on, the
    /// other kinds only while billing notes are on. The free note pitches
    /// Premium, so it is withdrawn once Premium is on, a plan is on file or the
    /// user has signed in to billing. A withdrawn row stays on file, so it never
    /// comes back as a new delivery.
    pub fn visible_for(&self, inputs: &Inputs) -> Vec<Row> {
        let pitched = inputs.premium_access || inputs.has_subscription || inputs.signed_in;
        self.visible()
            .into_iter()
            .filter(|r| match r.kind.as_str() {
                TIP => inputs.tips || r.picked,
                kind => inputs.billing_notes && !(pitched && kind == FREE_NUDGE),
            })
            .collect()
    }

    /// True when `id` named a row that changed.
    pub fn mark_seen(&mut self, id: &str) -> bool {
        match self.rows.iter_mut().find(|r| r.id == id && !r.seen) {
            Some(row) => {
                row.seen = true;
                true
            }
            None => false,
        }
    }

    /// Forgets every delivered tip, read, dismissed or not, so the tips start over from tip 1
    /// ("Start the lessons again"). The other kinds stay on file. Answers how many went.
    pub fn reset_tips(&mut self) -> usize {
        let before = self.rows.len();
        self.rows.retain(|r| r.kind != TIP);
        self.tips_restarted = true;
        before - self.rows.len()
    }

    /// Lesson `n` picked in Settings > Help > Lessons: it arrives now in the lessons' thread.
    /// A lesson not in the thread (never delivered, or deleted) arrives at `now_ms`, unread; one
    /// already listed stays as it is. Answers the row, or None for a lesson the app does not have
    /// ready. Picked with the tips off, it is listed all the same (`picked`).
    pub fn deliver_tip(&mut self, n: u32, inputs: &Inputs, now_ms: i64) -> Option<Row> {
        if n == 0 || n > inputs.tips_ready {
            return None;
        }
        let id = format!("{TIP}:{n}");
        if let Some(row) = self.rows.iter_mut().find(|r| r.id == id) {
            if row.dismissed {
                row.dismissed = false;
                row.seen = false;
                row.at_ms = now_ms;
            }
            if !inputs.tips {
                row.picked = true;
            }
            return Some(row.clone());
        }
        let row = Row { id, kind: TIP.to_string(), at_ms: now_ms, seen: false, dismissed: false, picked: true };
        self.rows.push(row.clone());
        Some(row)
    }

    /// Takes in the lessons another device delivered (its QR code). One missing here is added as it
    /// was there; one on both keeps the earlier day, and read or deleted on either stays so. Doing
    /// it twice changes nothing. A day ahead of this clock reads as now, or no note would come
    /// until it passed.
    pub fn merge_tips(&mut self, rows: &[Row], now_ms: i64) {
        for row in rows.iter().filter(|r| r.tip_number().is_some()) {
            let at_ms = row.at_ms.min(now_ms);
            match self.rows.iter_mut().find(|r| r.id == row.id) {
                Some(mine) => {
                    mine.at_ms = mine.at_ms.min(at_ms);
                    mine.seen |= row.seen;
                    mine.dismissed |= row.dismissed;
                }
                None => self.rows.push(Row { at_ms, ..row.clone() }),
            }
        }
    }

    /// True when `id` named a row that changed.
    pub fn dismiss(&mut self, id: &str) -> bool {
        match self.rows.iter_mut().find(|r| r.id == id && !r.dismissed) {
            Some(row) => {
                row.dismissed = true;
                row.seen = true;
                true
            }
            None => false,
        }
    }
}

/// Decide whether a message is due at `now_ms`; deliver at most one by pushing
/// it onto `store` and returning it. Also stamps `free_since_ms` the first time
/// a finished onboarding with no subscription is seen (billing notes on).
pub fn evaluate(inputs: &Inputs, store: &mut Store, now_ms: i64) -> Option<Row> {
    if !inputs.billing_notes && !inputs.tips {
        return None;
    }
    let free = !inputs.premium_access && !inputs.has_subscription;
    if inputs.billing_notes && inputs.onboarding_complete && free && store.free_since_ms.is_none() {
        store.free_since_ms = Some(now_ms);
    }
    // "Start the lessons again": tip 1 comes now, before anything else and whatever came today.
    if store.tips_restarted {
        if let Some((kind, id)) = due_tip(inputs, store, now_ms).filter(|(_, id)| id == &format!("{TIP}:1")) {
            store.tips_restarted = false;
            let row = Row { id, kind: kind.to_string(), at_ms: now_ms, seen: false, dismissed: false, picked: false };
            store.rows.push(row.clone());
            return Some(row);
        }
    }
    // One note a day across every kind, tips included.
    if store.rows.iter().any(|r| !r.picked && now_ms - r.at_ms < MIN_GAP_MS) {
        return None;
    }
    // A billing note due today goes before a tip; the tip waits a day.
    let billing = if inputs.billing_notes { due(inputs, store, now_ms, free) } else { None };
    let (kind, id) = billing.or_else(|| due_tip(inputs, store, now_ms))?;
    let row = Row { id, kind: kind.to_string(), at_ms: now_ms, seen: false, dismissed: false, picked: false };
    store.rows.push(row.clone());
    Some(row)
}

/// The first kind that is due and has not been delivered for this occasion.
fn due(inputs: &Inputs, store: &Store, now_ms: i64, free: bool) -> Option<(&'static str, String)> {
    let within = |age: i64, from: i64, to: i64| age >= from && age <= to;
    let mut candidates: Vec<(&'static str, String)> = Vec::new();

    if let (true, true, Some("trialing"), Some(end)) =
        (inputs.premium_access, inputs.has_subscription, inputs.status.as_deref(), inputs.period_end_ms)
    {
        if end > now_ms && end - now_ms <= TRIAL_WARNING_MS {
            candidates.push((TRIAL_ENDING, format!("{TRIAL_ENDING}:{}", end / DAY_MS)));
        }
    }
    if let (false, Some(started)) = (inputs.premium_access, inputs.checkout_started_ms) {
        if within(now_ms - started, CHECKOUT_WAIT_MS, CHECKOUT_STALE_MS) {
            candidates.push((CHECKOUT_LEFT, format!("{CHECKOUT_LEFT}:{started}")));
        }
    }
    if let (false, true, Some("canceled"), Some(end)) =
        (inputs.premium_access, inputs.has_subscription, inputs.status.as_deref(), inputs.period_end_ms)
    {
        if within(now_ms - end, ENDED_WAIT_MS, ENDED_STALE_MS) {
            candidates.push((PLAN_ENDED, format!("{PLAN_ENDED}:{}", end / DAY_MS)));
        }
    }
    if inputs.onboarding_complete
        && free
        && !inputs.signed_in
        && inputs.checkout_started_ms.is_none()
        && store.free_since_ms.is_some_and(|since| now_ms - since >= FREE_WAIT_MS)
    {
        candidates.push((FREE_NUDGE, FREE_NUDGE.to_string()));
    }

    candidates.into_iter().find(|(_, id)| !store.rows.iter().any(|r| &r.id == id))
}

/// The next daily tip, when it is due: the lowest ready tip not on file (a
/// dismissed one is), and the `d`-th delivered by the day comes `d` days after
/// the first account. A lesson picked in Settings is skipped and does not count.
fn due_tip(inputs: &Inputs, store: &Store, now_ms: i64) -> Option<(&'static str, String)> {
    let started = inputs.tips_started_ms.filter(|_| inputs.tips)?;
    let d = store.rows.iter().filter(|r| r.kind == TIP && !r.picked).count() as i64 + 1;
    if now_ms < started + d * DAY_MS {
        return None;
    }
    (1..=inputs.tips_ready)
        .map(|n| format!("{TIP}:{n}"))
        .find(|id| !store.rows.iter().any(|r| &r.id == id))
        .map(|id| (TIP, id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::HOUR_MS;
    use serde_json::json;

    const NOW: i64 = 1_800_000_000_000;

    fn free() -> Inputs {
        Inputs { billing_notes: true, onboarding_complete: true, ..Default::default() }
    }

    fn trialing(period_end_ms: i64) -> Inputs {
        Inputs {
            billing_notes: true,
            onboarding_complete: true,
            premium_access: true,
            has_subscription: true,
            status: Some("trialing".into()),
            period_end_ms: Some(period_end_ms),
            ..Default::default()
        }
    }

    fn ended(period_end_ms: i64) -> Inputs {
        Inputs {
            billing_notes: true,
            onboarding_complete: true,
            has_subscription: true,
            status: Some("canceled".into()),
            period_end_ms: Some(period_end_ms),
            ..Default::default()
        }
    }

    fn row(id: &str, kind: &str, at_ms: i64) -> Row {
        Row { id: id.into(), kind: kind.into(), at_ms, seen: false, dismissed: false, picked: false }
    }

    // ── trial-ending ──

    #[test]
    fn trial_ending_is_delivered_inside_two_days_and_once_per_trial_end() {
        let mut store = Store::default();
        let inputs = trialing(NOW + 36 * HOUR_MS);
        let delivered = evaluate(&inputs, &mut store, NOW).expect("a trial ending in 36 hours is due");
        assert_eq!(delivered.kind, TRIAL_ENDING);
        assert!(delivered.id.starts_with("trial-ending:"), "{}", delivered.id);
        assert_eq!(delivered.at_ms, NOW);
        assert!(!delivered.seen && !delivered.dismissed);
        assert_eq!(store.rows, vec![delivered]);
        assert!(evaluate(&inputs, &mut store, NOW + 25 * HOUR_MS).is_none(), "the same trial end is never delivered twice");
    }

    #[test]
    fn trial_ending_waits_until_it_is_close_and_stops_once_it_is_over() {
        let mut store = Store::default();
        assert!(evaluate(&trialing(NOW + 3 * DAY_MS), &mut store, NOW).is_none());
        assert!(evaluate(&trialing(NOW - HOUR_MS), &mut store, NOW).is_none());
        assert!(store.rows.is_empty());
    }

    #[test]
    fn a_paid_plan_gets_no_trial_note() {
        let mut inputs = trialing(NOW + DAY_MS);
        inputs.status = Some("active".into());
        assert!(evaluate(&inputs, &mut Store::default(), NOW).is_none());
    }

    // ── checkout-left ──

    #[test]
    fn checkout_left_is_due_a_day_after_the_checkout_opened_and_only_that_week() {
        let mut inputs = free();
        inputs.checkout_started_ms = Some(NOW - 25 * HOUR_MS);
        let delivered = evaluate(&inputs, &mut Store::default(), NOW).expect("25 hours after the checkout");
        assert_eq!(delivered.kind, CHECKOUT_LEFT);
        assert_eq!(delivered.id, format!("checkout-left:{}", NOW - 25 * HOUR_MS));

        inputs.checkout_started_ms = Some(NOW - 23 * HOUR_MS);
        assert!(evaluate(&inputs, &mut Store::default(), NOW).is_none(), "too soon");
        inputs.checkout_started_ms = Some(NOW - 8 * DAY_MS);
        assert!(evaluate(&inputs, &mut Store::default(), NOW).is_none(), "too old to nag about");
    }

    #[test]
    fn checkout_left_is_silent_once_premium_is_on() {
        let mut inputs = trialing(NOW + 30 * DAY_MS);
        inputs.checkout_started_ms = Some(NOW - 2 * DAY_MS);
        assert!(evaluate(&inputs, &mut Store::default(), NOW).is_none());
    }

    #[test]
    fn each_checkout_attempt_is_its_own_occasion() {
        let mut store = Store::default();
        let mut inputs = free();
        inputs.checkout_started_ms = Some(NOW - 2 * DAY_MS);
        assert!(evaluate(&inputs, &mut store, NOW).is_some());
        assert!(evaluate(&inputs, &mut store, NOW + 2 * DAY_MS).is_none(), "same attempt, same note");
        let later = NOW + 5 * DAY_MS;
        inputs.checkout_started_ms = Some(later - 2 * DAY_MS);
        assert!(evaluate(&inputs, &mut store, later).is_some(), "a new attempt may be followed up again");
    }

    // ── plan-ended ──

    #[test]
    fn plan_ended_is_due_a_day_after_the_end_and_for_a_month() {
        let delivered = evaluate(&ended(NOW - 2 * DAY_MS), &mut Store::default(), NOW).expect("ended two days ago");
        assert_eq!(delivered.kind, PLAN_ENDED);
        assert!(delivered.id.starts_with("plan-ended:"));
        assert!(evaluate(&ended(NOW - 12 * HOUR_MS), &mut Store::default(), NOW).is_none(), "too soon");
        assert!(evaluate(&ended(NOW - 40 * DAY_MS), &mut Store::default(), NOW).is_none(), "too long ago");
    }

    #[test]
    fn a_cancelled_plan_still_inside_its_paid_period_is_not_ended() {
        let mut inputs = ended(NOW + 10 * DAY_MS);
        inputs.premium_access = true;
        assert!(evaluate(&inputs, &mut Store::default(), NOW).is_none());
    }

    // ── free-nudge ──

    #[test]
    fn free_nudge_counts_four_days_from_the_first_sighting_and_comes_once() {
        let mut store = Store::default();
        let inputs = free();
        assert!(evaluate(&inputs, &mut store, NOW).is_none());
        assert_eq!(store.free_since_ms, Some(NOW), "the first sighting is stamped");

        assert!(evaluate(&inputs, &mut store, NOW + 4 * DAY_MS - 1).is_none());
        assert_eq!(store.free_since_ms, Some(NOW), "stamped once, never moved");
        let delivered = evaluate(&inputs, &mut store, NOW + 4 * DAY_MS).expect("four days on");
        assert_eq!(delivered.kind, FREE_NUDGE);
        assert_eq!(delivered.id, "free-nudge");
        assert!(evaluate(&inputs, &mut store, NOW + 30 * DAY_MS).is_none(), "once ever");
    }

    #[test]
    fn free_nudge_needs_a_finished_onboarding_and_a_user_who_never_tried_to_buy() {
        let mut store = Store::default();
        let mut inputs = free();
        inputs.onboarding_complete = false;
        assert!(evaluate(&inputs, &mut store, NOW).is_none());
        assert_eq!(store.free_since_ms, None, "no clock starts before onboarding is done");

        let mut store = Store { tips_restarted: false, free_since_ms: Some(NOW - 10 * DAY_MS), rows: vec![] };
        let mut inputs = free();
        inputs.checkout_started_ms = Some(NOW - 10 * DAY_MS);
        assert!(evaluate(&inputs, &mut store, NOW).is_none(), "a checkout was opened: that path has its own note");

        let mut inputs = free();
        inputs.has_subscription = true;
        assert!(evaluate(&inputs, &mut store, NOW).is_none(), "a subscriber is not nudged");
    }

    // ── across kinds ──

    #[test]
    fn one_message_at_a_time_and_a_day_apart() {
        let mut store = Store { tips_restarted: false, free_since_ms: Some(NOW - 10 * DAY_MS), rows: vec![row("trial-ending:1", TRIAL_ENDING, NOW - HOUR_MS)] };
        let inputs = free();
        assert!(evaluate(&inputs, &mut store, NOW).is_none(), "an hour after the last one");
        assert!(evaluate(&inputs, &mut store, NOW - HOUR_MS + DAY_MS - 1).is_none());
        assert!(evaluate(&inputs, &mut store, NOW - HOUR_MS + DAY_MS).is_some(), "a day after the last one");
    }

    #[test]
    fn a_dismissed_message_still_counts_as_delivered() {
        let mut store = Store { tips_restarted: false, free_since_ms: Some(NOW - 10 * DAY_MS), rows: vec![] };
        let delivered = evaluate(&free(), &mut store, NOW).expect("due");
        assert!(store.dismiss(&delivered.id));
        assert!(evaluate(&free(), &mut store, NOW + 5 * DAY_MS).is_none());
        assert!(store.visible().is_empty());
    }

    #[test]
    fn a_left_checkout_note_comes_before_a_plan_ended_note() {
        // Both are due; one is delivered per call, in this order.
        let mut store = Store::default();
        let mut inputs = ended(NOW - 3 * DAY_MS);
        inputs.checkout_started_ms = Some(NOW - 2 * DAY_MS);
        let delivered = evaluate(&inputs, &mut store, NOW).expect("due");
        assert_eq!(delivered.kind, CHECKOUT_LEFT);
        assert!(evaluate(&inputs, &mut store, NOW + 2 * DAY_MS).is_some_and(|r| r.kind == PLAN_ENDED));
    }

    #[test]
    fn turned_off_means_nothing_is_delivered_and_no_clock_starts() {
        let mut store = Store::default();
        let mut inputs = free();
        inputs.billing_notes = false;
        assert!(evaluate(&inputs, &mut store, NOW).is_none());
        assert!(evaluate(&inputs, &mut store, NOW + 30 * DAY_MS).is_none());
        assert_eq!(store, Store::default());
    }

    // ── tips ──

    /// Tips on, started at `started_ms`, the first `ready` tips approved; billing notes off.
    fn tipping(started_ms: i64, ready: u32) -> Inputs {
        Inputs { tips: true, tips_started_ms: Some(started_ms), tips_ready: ready, ..Default::default() }
    }

    fn ids(rows: &[Row]) -> Vec<&str> {
        rows.iter().map(|r| r.id.as_str()).collect()
    }

    #[test]
    fn tip_one_comes_the_day_after_the_first_account() {
        let mut store = Store::default();
        let inputs = tipping(NOW, 2);
        assert!(evaluate(&inputs, &mut store, NOW).is_none(), "not on the day the account was added");
        assert!(evaluate(&inputs, &mut store, NOW + DAY_MS - 1).is_none());
        let tip = evaluate(&inputs, &mut store, NOW + DAY_MS).expect("the day after");
        assert_eq!((tip.kind.as_str(), tip.id.as_str()), (TIP, "tip:1"));
    }

    #[test]
    fn tips_come_in_order_one_a_day() {
        let mut store = Store::default();
        let inputs = tipping(NOW, 2);
        assert_eq!(evaluate(&inputs, &mut store, NOW + DAY_MS).expect("tip 1").id, "tip:1");
        assert!(evaluate(&inputs, &mut store, NOW + 2 * DAY_MS - 1).is_none(), "a day apart");
        assert_eq!(evaluate(&inputs, &mut store, NOW + 2 * DAY_MS).expect("tip 2").id, "tip:2");
        assert_eq!(ids(&store.visible()), ["tip:2", "tip:1"]);
    }

    #[test]
    fn tip_n_is_not_due_before_n_days_from_the_start() {
        // Tip 1 came a day late; tip 2 still waits for its own day, not just the gap.
        let started = NOW - DAY_MS - 2 * HOUR_MS;
        let mut store = Store { tips_restarted: false, free_since_ms: None, rows: vec![row("tip:1", TIP, NOW - 25 * HOUR_MS)] };
        let inputs = tipping(started, 2);
        assert!(evaluate(&inputs, &mut store, NOW).is_none(), "a day after tip 1, but not two days after the start");
        assert_eq!(evaluate(&inputs, &mut store, started + 2 * DAY_MS).expect("day two").id, "tip:2");
    }

    #[test]
    fn only_ready_tips_are_delivered() {
        let mut store = Store::default();
        let inputs = tipping(NOW, 1);
        assert_eq!(evaluate(&inputs, &mut store, NOW + DAY_MS).expect("tip 1").id, "tip:1");
        assert!(evaluate(&inputs, &mut store, NOW + 30 * DAY_MS).is_none(), "tip 2 is not approved yet");
        assert!(evaluate(&tipping(NOW, 0), &mut Store::default(), NOW + 5 * DAY_MS).is_none(), "none approved");
    }

    #[test]
    fn a_dismissed_tip_still_counts_as_delivered() {
        let mut store = Store { tips_restarted: false, free_since_ms: None, rows: vec![row("tip:1", TIP, NOW - 3 * DAY_MS)] };
        assert!(store.dismiss("tip:1"));
        assert_eq!(evaluate(&tipping(NOW - 5 * DAY_MS, 3), &mut store, NOW).expect("next").id, "tip:2");
    }

    #[test]
    fn no_tip_before_the_first_account() {
        let mut inputs = tipping(NOW, 2);
        inputs.tips_started_ms = None;
        assert!(evaluate(&inputs, &mut Store::default(), NOW + 10 * DAY_MS).is_none());
    }

    #[test]
    fn reset_tips_clears_the_delivered_tips_and_starts_again_from_tip_one() {
        let mut store = Store {
            tips_restarted: false, free_since_ms: Some(5),
            rows: vec![row("tip:1", TIP, NOW - 3 * DAY_MS), row("tip:2", TIP, NOW - 2 * DAY_MS), row("a", PLAN_ENDED, 10)],
        };
        assert!(store.dismiss("tip:2"));
        assert_eq!(store.reset_tips(), 2, "dismissed tips go too");
        assert_eq!(ids(&store.rows), ["a"], "billing notes stay on file");
        assert_eq!(store.free_since_ms, Some(5));
        assert_eq!(store.reset_tips(), 0, "nothing left to clear");
        // Restarted now (the app backdates the start a day): tip 1 again at once, tip 2 tomorrow.
        let inputs = tipping(NOW - DAY_MS, 2);
        assert_eq!(evaluate(&inputs, &mut store, NOW).expect("tip 1 again").id, "tip:1");
        assert!(evaluate(&inputs, &mut store, NOW + DAY_MS - 1).is_none());
        assert_eq!(evaluate(&inputs, &mut store, NOW + DAY_MS).expect("tip 2").id, "tip:2");
    }

    #[test]
    fn after_a_restart_tip_one_is_not_held_back_by_a_note_from_earlier_that_day() {
        // "Start the lessons again" an hour after a billing note: lesson 1 still lands now.
        let mut store = Store { tips_restarted: false, free_since_ms: None, rows: vec![row("a", PLAN_ENDED, NOW - HOUR_MS)] };
        let inputs = tipping(NOW - DAY_MS, 2);
        assert!(evaluate(&inputs, &mut store, NOW).is_none(), "no restart: the gap holds tip 1");
        store.reset_tips();
        assert_eq!(evaluate(&inputs, &mut store, NOW).expect("tip 1 now").id, "tip:1");
        assert!(evaluate(&inputs, &mut store, NOW + HOUR_MS).is_none(), "tip 2 keeps the gap");
    }

    #[test]
    fn stopped_tips_deliver_nothing_and_hide_the_delivered_ones() {
        let mut store = Store { tips_restarted: false, free_since_ms: None, rows: vec![row("tip:1", TIP, NOW - 3 * DAY_MS), row("a", PLAN_ENDED, 10)] };
        let mut inputs = tipping(NOW - 5 * DAY_MS, 2);
        inputs.billing_notes = true;
        assert_eq!(ids(&store.visible_for(&inputs)), ["tip:1", "a"]);

        inputs.tips = false;
        assert!(evaluate(&inputs, &mut store, NOW).is_none(), "no tip 2 once stopped");
        assert_eq!(ids(&store.visible_for(&inputs)), ["a"], "tip rows disappear, billing notes stay");
        assert_eq!(store.rows.len(), 2, "kept on file");
    }

    #[test]
    fn a_billing_note_and_a_tip_on_the_same_day_send_the_note_first_and_the_tip_the_next_day() {
        let mut store = Store::default();
        let mut inputs = trialing(NOW + 36 * HOUR_MS);
        inputs.tips = true;
        inputs.tips_started_ms = Some(NOW - 2 * DAY_MS);
        inputs.tips_ready = 2;
        assert_eq!(evaluate(&inputs, &mut store, NOW).expect("one note").kind, TRIAL_ENDING);
        assert!(evaluate(&inputs, &mut store, NOW + HOUR_MS).is_none(), "one note a day across kinds");
        assert_eq!(evaluate(&inputs, &mut store, NOW + DAY_MS).expect("the next day").id, "tip:1");
    }

    #[test]
    fn with_billing_notes_off_tips_still_arrive_and_billing_notes_do_not() {
        // The App Store build: no billing notes, tips on.
        let mut store = Store::default();
        let mut inputs = trialing(NOW + 36 * HOUR_MS);
        inputs.billing_notes = false;
        inputs.tips = true;
        inputs.tips_started_ms = Some(NOW - 2 * DAY_MS);
        inputs.tips_ready = 2;
        assert_eq!(evaluate(&inputs, &mut store, NOW).expect("a tip").kind, TIP);
        assert!(evaluate(&inputs, &mut store, NOW + 3 * DAY_MS).is_some_and(|r| r.kind == TIP), "never the trial note");
        assert_eq!(store.free_since_ms, None, "no free clock without billing notes");

        let listed = Store { tips_restarted: false, free_since_ms: None, rows: vec![row("trial-ending:1", TRIAL_ENDING, 20), row("tip:1", TIP, 10)] };
        assert_eq!(ids(&listed.visible_for(&inputs)), ["tip:1"]);
    }

    #[test]
    fn reads_the_tip_facts_the_app_sends() {
        let inputs = Inputs::from_state(&json!({
            "lifecycleMessages": true, "billingNotes": false,
            "tips": true, "tipsStartedAt": 1_793_000_000_000_i64, "tipsReady": 2,
        }));
        assert!(!inputs.billing_notes, "billingNotes decides over lifecycleMessages");
        assert!(inputs.tips);
        assert_eq!(inputs.tips_started_ms, Some(1_793_000_000_000));
        assert_eq!(inputs.tips_ready, 2);
    }

    #[test]
    fn tips_are_off_unless_the_app_says_on() {
        let none = Inputs::from_state(&json!({}));
        assert!(!none.tips && none.tips_started_ms.is_none() && none.tips_ready == 0);
        assert!(!Inputs::from_state(&json!({ "tips": "yes", "tipsReady": -3 })).tips);
        assert_eq!(Inputs::from_state(&json!({ "tipsReady": -3 })).tips_ready, 0);
        // An older app sends only lifecycleMessages: billing notes follow it.
        assert!(Inputs::from_state(&json!({ "lifecycleMessages": true })).billing_notes);
        assert!(!Inputs::from_state(&json!({ "lifecycleMessages": false })).billing_notes);
        assert!(Inputs::from_state(&json!({ "lifecycleMessages": false, "billingNotes": true })).billing_notes);
    }

    // ── reading the settings state ──

    #[test]
    fn reads_the_settings_state_the_app_sends() {
        let inputs = Inputs::from_state(&json!({
            "lifecycleMessages": true,
            "onboardingComplete": true,
            "lifecycleCheckoutAt": 1_793_000_000_000_i64,
            "signedIn": true,
            "billingProfile": {
                "premiumAccess": true, "hasSubscription": true, "status": "trialing",
                "currentPeriodEnd": "2026-11-05T10:00:00.000Z",
            },
        }));
        assert_eq!(inputs, Inputs {
            billing_notes: true,
            onboarding_complete: true,
            premium_access: true,
            has_subscription: true,
            status: Some("trialing".into()),
            period_end_ms: Some(1_793_872_800_000),
            checkout_started_ms: Some(1_793_000_000_000),
            signed_in: true,
            ..Default::default()
        });
    }

    #[test]
    fn reads_a_period_end_in_every_form_the_server_has_used() {
        for end in [json!("2026-11-05 10:00:00"), json!("2026-11-05T10:00:00Z"), json!(1_793_872_800_i64), json!(1_793_872_800_000_i64)] {
            let inputs = Inputs::from_state(&json!({ "billingProfile": { "currentPeriodEnd": end } }));
            assert_eq!(inputs.period_end_ms, Some(1_793_872_800_000), "{end}");
        }
        assert_eq!(Inputs::from_state(&json!({ "billingProfile": { "currentPeriodEnd": "soon" } })).period_end_ms, None);
    }

    #[test]
    fn a_missing_or_mistyped_field_is_absent_and_only_an_explicit_false_turns_it_off() {
        let on = Inputs::from_state(&json!({}));
        assert!(on.billing_notes);
        assert!(!on.onboarding_complete && !on.premium_access && !on.has_subscription);
        assert_eq!((on.status, on.period_end_ms, on.checkout_started_ms), (None, None, None));

        let odd = Inputs::from_state(&json!({ "lifecycleMessages": "no", "billingProfile": "x", "onboardingComplete": 1 }));
        assert!(odd.billing_notes && !odd.onboarding_complete);

        assert!(!Inputs::from_state(&json!({ "lifecycleMessages": false })).billing_notes);
        assert!(Inputs::from_state(&Value::Null).billing_notes);
    }

    // ── the store ──

    #[test]
    fn the_store_survives_a_restart_and_a_damaged_file_is_an_empty_one() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(Store::load(dir.path()), Store::default());

        let mut store = Store { tips_restarted: false, free_since_ms: Some(NOW), rows: vec![row("free-nudge", FREE_NUDGE, NOW)] };
        store.save(dir.path()).unwrap();
        assert_eq!(Store::load(dir.path()), store);

        std::fs::write(Store::path(dir.path()), b"{not json").unwrap();
        assert_eq!(Store::load(dir.path()), Store::default());
    }

    #[test]
    fn the_rows_are_listed_newest_first_without_the_dismissed() {
        let mut store = Store { tips_restarted: false, free_since_ms: None, rows: vec![row("a", PLAN_ENDED, 10), row("b", FREE_NUDGE, 30), row("c", CHECKOUT_LEFT, 20)] };
        assert_eq!(store.visible().iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["b", "c", "a"]);
        assert!(store.dismiss("c"));
        assert!(!store.dismiss("c"), "already dismissed");
        assert!(!store.dismiss("nope"));
        assert_eq!(store.visible().iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
    }

    #[test]
    fn the_free_note_is_withdrawn_once_premium_is_bought_or_the_user_signs_in() {
        let store = Store { tips_restarted: false, free_since_ms: Some(NOW), rows: vec![row("free-nudge", FREE_NUDGE, 30), row("a", PLAN_ENDED, 10)] };
        let ids = |inputs: &Inputs| store.visible_for(inputs).iter().map(|r| r.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids(&free()), ["free-nudge", "a"], "a free user who is not signed in still sees it");

        let premium = Inputs { premium_access: true, signed_in: true, ..free() };
        assert_eq!(ids(&premium), ["a"], "premium bought");
        let subscribed = Inputs { has_subscription: true, ..free() };
        assert_eq!(ids(&subscribed), ["a"], "a subscription on file");
        let signed_in = Inputs { signed_in: true, ..free() };
        assert_eq!(ids(&signed_in), ["a"], "signed in, even on the free plan");
        assert_eq!(store.rows.len(), 2, "kept on file so it is never delivered again");
    }

    #[test]
    fn signed_in_is_the_flag_the_app_sends_not_a_left_over_profile() {
        assert!(!Inputs::from_state(&json!({})).signed_in);
        assert!(!Inputs::from_state(&json!({ "signedIn": "yes" })).signed_in);
        // A sign-in that granted nothing keeps its profile but stays signed out.
        assert!(!Inputs::from_state(&json!({ "signedIn": false, "billingProfile": { "premiumAccess": false } })).signed_in);
        assert!(Inputs::from_state(&json!({ "signedIn": true })).signed_in);
    }

    #[test]
    fn a_signed_in_user_is_never_delivered_the_free_note() {
        let mut store = Store { tips_restarted: false, free_since_ms: Some(NOW - 10 * DAY_MS), rows: vec![] };
        let inputs = Inputs { signed_in: true, ..free() };
        assert!(evaluate(&inputs, &mut store, NOW).is_none());
        assert!(store.rows.is_empty(), "nothing on file to resurface after a sign-out");
    }

    #[test]
    fn marking_a_row_seen_changes_it_once() {
        let mut store = Store { tips_restarted: false, free_since_ms: None, rows: vec![row("a", PLAN_ENDED, 10)] };
        assert!(store.mark_seen("a"));
        assert!(!store.mark_seen("a"));
        assert!(!store.mark_seen("nope"));
        assert!(store.rows[0].seen && !store.rows[0].dismissed);
    }

    #[test]
    fn a_lesson_picked_in_settings_arrives_now_unread_and_listed_while_tips_are_off() {
        let mut store = Store { tips_restarted: false, free_since_ms: None, rows: vec![row("tip:1", TIP, NOW - 3 * DAY_MS)] };
        let mut inputs = tipping(NOW - 5 * DAY_MS, 25);
        inputs.tips = false;
        let picked = store.deliver_tip(13, &inputs, NOW).expect("lesson 13 arrives");
        assert_eq!((picked.id.as_str(), picked.kind.as_str(), picked.at_ms, picked.seen, picked.picked), ("tip:13", TIP, NOW, false, true));
        assert_eq!(ids(&store.visible_for(&inputs)), ["tip:13"], "the tips are off: only the picked lesson is listed");
        inputs.tips = true;
        assert_eq!(ids(&store.visible_for(&inputs)), ["tip:13", "tip:1"]);
        assert!(store.deliver_tip(0, &inputs, NOW).is_none());
        assert!(store.deliver_tip(26, &inputs, NOW).is_none(), "past the ready lessons");
    }

    #[test]
    fn a_lesson_picked_again_after_its_delete_comes_back_now_unread() {
        let inputs = tipping(NOW - 5 * DAY_MS, 25);
        let mut store = Store::default();
        store.deliver_tip(4, &inputs, NOW - DAY_MS).unwrap();
        store.mark_seen("tip:4");
        store.dismiss("tip:4");
        let again = store.deliver_tip(4, &inputs, NOW).expect("it comes back");
        assert_eq!((again.at_ms, again.seen, again.dismissed), (NOW, false, false));
        assert_eq!(store.rows.len(), 1, "one row per lesson");
        // Still in the thread: picked once more, nothing changes.
        assert_eq!(store.deliver_tip(4, &inputs, NOW + HOUR_MS).expect("listed").at_ms, NOW);
    }

    #[test]
    fn a_picked_lesson_keeps_the_daily_pace_and_is_never_delivered_twice() {
        let inputs = tipping(NOW - 2 * DAY_MS, 3);
        let mut store = Store::default();
        assert_eq!(evaluate(&inputs, &mut store, NOW - DAY_MS).expect("tip 1").id, "tip:1");
        store.deliver_tip(2, &inputs, NOW - HOUR_MS).unwrap();
        // The picked one holds no gap and is skipped: the next daily lesson is 3, on day 2.
        assert_eq!(evaluate(&inputs, &mut store, NOW).expect("the day's lesson").id, "tip:3");
        assert!(evaluate(&inputs, &mut store, NOW + 3 * DAY_MS).is_none(), "every ready lesson is in");
        assert_eq!(store.rows.iter().filter(|r| r.id == "tip:2").count(), 1);
    }

    #[test]
    fn lessons_from_another_device_join_and_the_next_comes_a_day_later() {
        let tip = |n: u32, at_ms, seen, dismissed| Row { id: format!("tip:{n}"), kind: TIP.into(), at_ms, seen, dismissed, picked: false };
        let mut store = Store { rows: vec![tip(1, NOW, false, false), tip(2, NOW, true, true)], ..Store::default() };
        let theirs = [
            tip(1, NOW - 3 * DAY_MS, true, false),
            tip(2, NOW - 2 * DAY_MS, false, false),
            tip(3, NOW + HOUR_MS, false, true),
            tip(0, NOW, false, false),
            row("free-nudge", FREE_NUDGE, NOW),
        ];
        store.merge_tips(&theirs, NOW);
        assert_eq!(store.rows, [tip(1, NOW - 3 * DAY_MS, true, false), tip(2, NOW - 2 * DAY_MS, true, true), tip(3, NOW, false, true)]);
        let once = store.clone();
        store.merge_tips(&theirs, NOW);
        assert_eq!(store, once, "a second scan changes nothing");

        let inputs = tipping(NOW - 9 * DAY_MS, 25);
        assert!(evaluate(&inputs, &mut store, NOW + HOUR_MS).is_none(), "no burst");
        assert_eq!(evaluate(&inputs, &mut store, NOW + DAY_MS).expect("the next one").id, "tip:4");
    }

    #[test]
    fn the_row_json_is_what_the_app_reads() {
        let v = serde_json::to_value(row("free-nudge", FREE_NUDGE, 5)).unwrap();
        assert_eq!(v, json!({ "id": "free-nudge", "kind": "free-nudge", "atMs": 5, "seen": false, "dismissed": false }));
    }
}
