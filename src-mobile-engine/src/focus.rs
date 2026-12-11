//! `mobile.focus.*`: desktop's Focus session (focusStore.js) on the phone: a countdown that covers
//! the app while it runs (src/mobile/FocusLock.jsx). Kept here, not in the page, so a restart
//! comes back covered and the background run holds new-mail notifications while it runs
//! ([`holding`]: background.rs posts nothing and keeps its watermarks, so the mail is announced
//! by the first run after it).
//!
//! - `mobile.focus.get {}` -> `{endsAt: ms|null, durationMin, scene}`; a session past its end reads
//!   as none (and is cleared). `durationMin` and `scene` are the last ones chosen.
//! - `mobile.focus.start {minutes: 1..=480, scene?}` -> the same. Starting is Premium
//!   (`PREMIUM_REQUIRED`); a running session is not, a lapse never unlocks it (desktop's rule).
//! - `mobile.focus.stop {}` -> the same: unlocked early.
//!
//! Stored in settings `focus.session` (engine-internal).
use crate::db::{Engine, Shared};
use crate::rpc::{parse, RpcError};
use crate::settings::{get_in, put_in, FOCUS_SESSION};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const SCENES: [&str; 4] = ["countryside", "sea", "town", "none"];
const MAX_MIN: i64 = 480;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
struct Session {
    ends_at: Option<i64>,
    duration_min: i64,
    scene: String,
}

impl Default for Session {
    fn default() -> Self {
        Session { ends_at: None, duration_min: 25, scene: "countryside".into() }
    }
}

fn internal(e: impl std::fmt::Display) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn load(shared: &Shared) -> Result<Session, RpcError> {
    let v = shared.read(|c| get_in(c, FOCUS_SESSION)).map_err(internal)?;
    let mut s: Session = v.and_then(|v| serde_json::from_str(&v).ok()).unwrap_or_default();
    if !SCENES.contains(&s.scene.as_str()) {
        s.scene = Session::default().scene;
    }
    Ok(s)
}

fn save(shared: &Shared, s: &Session) -> Result<(), RpcError> {
    let text = serde_json::to_string(s).map_err(internal)?;
    shared.write(|c| put_in(c, FOCUS_SESSION, &text)).map_err(internal)
}

fn answer(s: &Session) -> Value {
    json!({ "endsAt": s.ends_at, "durationMin": s.duration_min, "scene": s.scene })
}

/// The session now: one past its end is cleared.
fn current(shared: &Shared) -> Result<Session, RpcError> {
    let mut s = load(shared)?;
    if s.ends_at.is_some_and(|end| end <= crate::premium::now(shared)) {
        s.ends_at = None;
        save(shared, &s)?;
    }
    Ok(s)
}

/// True while a session runs: new-mail notifications wait (background.rs).
pub(crate) fn holding(shared: &Shared) -> bool {
    load(shared).ok().and_then(|s| s.ends_at).is_some_and(|end| end > crate::premium::now(shared))
}

pub(crate) fn get(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    Ok(answer(&current(engine.shared())?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartParams {
    minutes: i64,
    #[serde(default)]
    scene: Option<String>,
}

pub(crate) fn start(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: StartParams = parse(params)?;
    if !(1..=MAX_MIN).contains(&p.minutes) {
        return Err(RpcError::Invalid("minutes is 1 to 480".into()));
    }
    let shared = engine.shared();
    if !crate::premium::active(shared) {
        return Err(RpcError::Premium("PREMIUM_REQUIRED"));
    }
    let mut s = load(shared)?;
    if let Some(scene) = p.scene.filter(|sc| SCENES.contains(&sc.as_str())) {
        s.scene = scene;
    }
    s.duration_min = p.minutes;
    s.ends_at = Some(crate::premium::now(shared) + p.minutes * 60_000);
    save(shared, &s)?;
    Ok(answer(&s))
}

pub(crate) fn stop(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let mut s = load(shared)?;
    if s.ends_at.take().is_some() {
        save(shared, &s)?;
    }
    Ok(answer(&s))
}
