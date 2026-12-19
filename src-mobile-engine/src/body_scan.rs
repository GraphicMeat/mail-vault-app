//! Desktop's `body.*` reader scan on the phone (daemon `handlers/body.rs`), core `body_scan` with
//! the daemon's params and reply shapes, for the desktop UI the phone runs. No network.
//!
//! - `mobile.body.scan {html, blocking, links, texts}` -> core `scan_body`'s answer.
//! - `mobile.body.classifyLinks {links: [{href, text}], texts}` -> one verdict per link.
//! - `mobile.body.verdicts {rows?, linkSafetyEnabled?, backfill?, limit?}` -> `{rows, trackers}`.
//!   `rows` wear the sender and Reply-To alerts while link safety is on; the phone has no settings
//!   document, so no persisted `linkAlerts` / `trackerAlerts` are added. `backfill` answers the
//!   tracker verdicts the phone recorded for messages it opened (`tracking.rs`); it reads no body.

use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use mailvault_core::body_scan::{self, RowSettings, Texts};
use serde::Deserialize;
use serde_json::{json, Map, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScanParams {
    #[serde(default)]
    html: String,
    #[serde(default)]
    blocking: bool,
    #[serde(default)]
    links: bool,
    #[serde(default)]
    texts: Option<Value>,
}

pub(crate) fn scan(_: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ScanParams = parse(params)?;
    Ok(body_scan::scan_body(&p.html, body_scan::tracker_policy(p.blocking), p.links, &Texts::from_value(p.texts.as_ref())))
}

/// Only `href` and `text` are read; anything else on a link is ignored, as the daemon does.
#[derive(Deserialize)]
struct Link {
    #[serde(default)]
    href: String,
    #[serde(default)]
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LinksParams {
    #[serde(default)]
    links: Vec<Link>,
    #[serde(default)]
    texts: Option<Value>,
}

pub(crate) fn classify_links(_: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: LinksParams = parse(params)?;
    let texts = Texts::from_value(p.texts.as_ref());
    let out: Vec<Value> = p.links.iter().map(|l| serde_json::to_value(body_scan::classify_link(&l.href, &l.text, &texts)).unwrap_or(Value::Null)).collect();
    Ok(Value::Array(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Backfill {
    key: String,
    account_id: String,
    mailbox: String,
    uid: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VerdictParams {
    #[serde(default)]
    rows: Vec<Value>,
    #[serde(default)]
    link_safety_enabled: bool,
    #[serde(default)]
    backfill: Vec<Backfill>,
    limit: Option<usize>,
}

pub(crate) fn verdicts(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: VerdictParams = parse(params)?;
    let settings = RowSettings { link_safety_enabled: p.link_safety_enabled, ..RowSettings::default() };
    let mut rows = Map::new();
    for row in &p.rows {
        let Some(id) = row.get("id").and_then(Value::as_str) else { continue };
        let found = body_scan::row_alerts(row, row.get("key").and_then(Value::as_str), &settings);
        if !found.is_empty() {
            rows.insert(id.to_string(), Value::Object(found));
        }
    }
    // The daemon's bounds: 40 by default, 200 at most.
    let limit = p.limit.unwrap_or(40).min(200);
    let trackers = engine
        .read(|c| {
            let mut out = Map::new();
            for b in p.backfill.iter().take(limit) {
                let key = crate::tracking::key(c, &b.account_id, &b.mailbox, b.uid)?;
                let Some(found) = crate::settings::get_in(c, &key)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()) else { continue };
                out.insert(b.key.clone(), json!({ "count": found["n"], "vendors": found["v"] }));
            }
            Ok(out)
        })
        .map_err(|e| RpcError::Internal(e.to_string()))?;
    Ok(json!({ "rows": rows, "trackers": trackers }))
}
