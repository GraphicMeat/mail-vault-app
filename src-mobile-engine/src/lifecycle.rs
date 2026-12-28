//! `mobile.lifecycle.*`: desktop's notes from MailVault: about Premium, pinned above the inbox, and
//! the daily lessons, one thread in the list. Core decides what is due (`mailvault_core::lifecycle_mail`,
//! the same rules as desktop's `lifecycle.sync`); the phone's facts come from the engine itself:
//! Premium from `premium::active`, the website plan's state and period from the Premium cache, the
//! tour from `onboardingComplete`, the switch from the `lifecycleMessages` pref. So a website trial or
//! plan that ends has its note here too, and a phone without a subscription the free nudge, four days
//! after a finished tour, once ever. The phone opens no web checkout, so it has no note about one. The
//! lessons' facts (`tips`, `tipsStartedAt`, `tipsReady`) are the page's, in `state`, as desktop's app
//! sends them.
//!
//! - `mobile.lifecycle.sync {state?}` -> `{rows}` (core `Row`): delivers at most one due note or
//!   lesson and lists every one not dismissed, newest first. Switched off: none listed or delivered.
//! - `mobile.lifecycle.deliverTip {n, state?}` -> `{id, rows}`: lesson `n` arrives now (picked in
//!   Settings); `id` is null for one the page does not have ready.
//! - `mobile.lifecycle.resetTips {}` -> `{ok, removed}`: forgets the delivered lessons.
//! - `mobile.lifecycle.markSeen {id}`, `mobile.lifecycle.dismiss {id}` -> `{ok: true}`.
//!
//! The store lives in the settings table (`premium.lifecycle`, an engine-internal key).
use crate::db::{lock, Engine, Shared};
use crate::rpc::RpcError;
use crate::settings::{get_in, put_in, ONBOARDING_COMPLETE, PREMIUM_LIFECYCLE, SHARED_SETTINGS};
use mailvault_core::lifecycle_mail::{self, Inputs, Store};
use mailvault_core::transfer::phone::PhoneLessons;
use serde_json::{json, Value};
use std::sync::Mutex;

/// One read-change-write at a time (launch and a return to the front can overlap).
static STORE_LOCK: Mutex<()> = Mutex::new(());

fn inputs(shared: &Shared, params: &Value) -> Result<Inputs, RpcError> {
    let (enabled, onboarded) = shared
        .read(|c| Ok((get_in(c, "lifecycleMessages")?, get_in(c, ONBOARDING_COMPLETE)?)))
        .map_err(|e| RpcError::Internal(e.to_string()))?;
    let premium = crate::premium::active(shared);
    // The server's last answer, not the customer on file: that stays after the plan is gone.
    let (status, period_end_ms) = crate::premium::web_plan(shared);
    let page = Inputs::from_state(params.get("state").unwrap_or(&Value::Null));
    Ok(Inputs {
        billing_notes: enabled.as_deref() != Some("false"),
        onboarding_complete: onboarded.as_deref() == Some("true"),
        premium_access: premium,
        has_subscription: premium || status.is_some(),
        status,
        period_end_ms,
        signed_in: crate::premium::awaits_answer(shared),
        tips: page.tips,
        tips_started_ms: page.tips_started_ms,
        tips_ready: page.tips_ready,
        ..Default::default()
    })
}

fn change(shared: &Shared, f: impl FnOnce(&mut Store) -> Value) -> Result<Value, RpcError> {
    let _one = lock(&STORE_LOCK);
    let stored = shared.read(|c| get_in(c, PREMIUM_LIFECYCLE)).map_err(|e| RpcError::Internal(e.to_string()))?;
    // A value that does not read is an empty store: at worst one note is delivered again.
    let mut store: Store = stored.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let before = store.clone();
    let out = f(&mut store);
    if store != before {
        let text = serde_json::to_string(&store).map_err(|e| RpcError::Internal(e.to_string()))?;
        shared.write(|c| put_in(c, PREMIUM_LIFECYCLE, &text)).map_err(|e| RpcError::Internal(e.to_string()))?;
    }
    Ok(out)
}

/// The lessons of the computer's code (`transfer.rs`): each joins the ones here, and the day they
/// count from and a finished quiz go to the page's shared settings, which hold both.
pub(crate) fn import_lessons(engine: &Engine, lessons: &PhoneLessons) -> Result<(), RpcError> {
    let shared = engine.shared();
    let now = crate::premium::now(shared);
    change(shared, |store| {
        store.merge_tips(&lessons.rows, now);
        Value::Null
    })?;
    shared
        .write(|c| {
            let mut page = match get_in(c, SHARED_SETTINGS)?.and_then(|raw| serde_json::from_str(&raw).ok()) {
                Some(Value::Object(o)) => o,
                _ => serde_json::Map::new(),
            };
            if let Some(theirs) = lessons.started_at {
                let start = page.get("tipsStartedAt").and_then(Value::as_i64).map_or(theirs, |mine| mine.min(theirs));
                page.insert("tipsStartedAt".into(), json!(start));
            }
            if lessons.done {
                page.insert("tipsDone".into(), json!(true));
            }
            put_in(c, SHARED_SETTINGS, &Value::Object(page).to_string())
        })
        .map_err(|e| RpcError::Internal(e.to_string()))
}

fn id_of(params: &Value) -> Option<String> {
    params.get("id").and_then(Value::as_str).map(str::to_owned)
}

pub(crate) fn sync(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let inputs = inputs(shared, &params)?;
    let now = crate::premium::now(shared);
    change(shared, |store| {
        lifecycle_mail::evaluate(&inputs, store, now);
        json!({ "rows": store.visible_for(&inputs) })
    })
}

pub(crate) fn deliver_tip(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let inputs = inputs(shared, &params)?;
    let now = crate::premium::now(shared);
    let n = params.get("n").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()).unwrap_or(0);
    change(shared, |store| {
        let row = store.deliver_tip(n, &inputs, now);
        json!({ "id": row.map(|r| r.id), "rows": store.visible_for(&inputs) })
    })
}

pub(crate) fn reset_tips(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    change(engine.shared(), |store| json!({ "ok": true, "removed": store.reset_tips() }))
}

pub(crate) fn mark_seen(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let id = id_of(&params);
    change(engine.shared(), |store| {
        if let Some(id) = id {
            store.mark_seen(&id);
        }
        json!({ "ok": true })
    })
}

pub(crate) fn dismiss(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let id = id_of(&params);
    change(engine.shared(), |store| {
        if let Some(id) = id {
            store.dismiss(&id);
        }
        json!({ "ok": true })
    })
}
