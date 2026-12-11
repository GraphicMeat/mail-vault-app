//! `mobile.lifecycle.*`: desktop's notes from MailVault about Premium, pinned above the inbox
//! (src/mobile/LifecycleNotes.jsx). Core decides what is due (`mailvault_core::lifecycle_mail`,
//! the same rules as desktop's `lifecycle.sync`); the phone's facts come from the engine itself:
//! Premium from `premium::active`, signed in from a web customer on file, the tour from
//! `onboardingComplete`, the switch from the `lifecycleMessages` pref. The phone has no trial or
//! web checkout of its own (the store sells it), so in practice the note it delivers is the free
//! nudge, four days after a finished tour without Premium, once ever.
//!
//! - `mobile.lifecycle.sync {}` -> `{rows: [{id, kind, atMs, seen}]}`: delivers at most one due
//!   note and lists every one not dismissed, newest first. Switched off: no rows, nothing delivered.
//! - `mobile.lifecycle.markSeen {id}`, `mobile.lifecycle.dismiss {id}` -> `{ok: true}`.
//!
//! The store lives in the settings table (`premium.lifecycle`, an engine-internal key).
use crate::db::{lock, Engine, Shared};
use crate::rpc::RpcError;
use crate::settings::{get_in, put_in, ONBOARDING_COMPLETE, PREMIUM_LIFECYCLE};
use mailvault_core::lifecycle_mail::{self, Inputs, Store};
use serde_json::{json, Value};
use std::sync::Mutex;

/// One read-change-write at a time (launch and a return to the front can overlap).
static STORE_LOCK: Mutex<()> = Mutex::new(());

fn inputs(shared: &Shared) -> Result<Inputs, RpcError> {
    let (enabled, onboarded) = shared
        .read(|c| Ok((get_in(c, "lifecycleMessages")?, get_in(c, ONBOARDING_COMPLETE)?)))
        .map_err(|e| RpcError::Internal(e.to_string()))?;
    let premium = crate::premium::active(shared);
    Ok(Inputs {
        // The Premium notes; daily tips are desktop only, so `tips` stays off here.
        billing_notes: enabled.as_deref() != Some("false"),
        onboarding_complete: onboarded.as_deref() == Some("true"),
        premium_access: premium,
        has_subscription: premium,
        signed_in: crate::premium::signed_in(shared),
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

fn id_of(params: &Value) -> Option<String> {
    params.get("id").and_then(Value::as_str).map(str::to_owned)
}

pub(crate) fn sync(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    let shared = engine.shared();
    let inputs = inputs(shared)?;
    let now = crate::premium::now(shared);
    change(shared, |store| {
        lifecycle_mail::evaluate(&inputs, store, now);
        let rows = store.visible_for(&inputs);
        json!({ "rows": rows.iter().map(|r| json!({ "id": r.id, "kind": r.kind, "atMs": r.at_ms, "seen": r.seen })).collect::<Vec<_>>() })
    })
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
