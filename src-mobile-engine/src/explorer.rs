//! `mobile.explorer.browse`: desktop's Explorer (components/ExplorerView.jsx, utils/explorer.js) on
//! the phone (src/mobile/Explorer.jsx). One folder's listed mail (as the list shows it: not deleted
//! here, in the window, Hide view mail applied) as a tree the page walks one level at a time:
//!
//! - `date`: year, month (and day when `dateDepth` is `day`), then the messages.
//! - `sender`: one group per address (its most used name), then the messages.
//! - `conversation`: the date levels, then one group per conversation (the subject without its
//!   reply and forward prefixes), then the messages.
//!
//! `{accountId, folder, grouping, dateDepth?, path: [id], tzOffsetMin?}` -> `{path: [id], crumbs:
//! [{id, kind, label, year?, month?, day?}], groups: [{id, kind, label, detail, year?, month?,
//! day?, count, unread, lastMs}], rows: [row]}`. A path segment that no longer exists ends the path
//! there (desktop's `resolveExplorerPath`). Groups newest first (senders by their latest mail);
//! `rows` (the list's rows, newest first, at most [`ROW_CAP`]) only where the level has no groups.
//! Dates group in the page's time zone (`tzOffsetMin`, `Date.getTimezoneOffset()`); the page names
//! months and days in its language.
use crate::db::Engine;
use crate::rpc::{parse, RpcError, LISTED, ROW_COLUMNS};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

const ROW_CAP: usize = 500;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    account_id: String,
    folder: String,
    grouping: String,
    #[serde(default)]
    date_depth: Option<String>,
    #[serde(default)]
    path: Vec<String>,
    #[serde(default)]
    tz_offset_min: i64,
}

struct Msg {
    uid: i64,
    subject: String,
    name: String,
    address: String,
    date_ms: i64,
    seen: bool,
}

/// Civil (year, month, day) of a local day number (Howard Hinnant's `civil_from_days`).
fn civil(ms: i64, tz_offset_min: i64) -> (i64, u32, u32) {
    let local = ms - tz_offset_min * 60_000;
    let z = local.div_euclid(86_400_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

#[derive(Clone)]
struct Group {
    id: String,
    kind: &'static str,
    label: String,
    detail: String,
    date: Option<(i64, u32, Option<u32>)>,
    members: Vec<usize>,
}

impl Group {
    fn json(&self, msgs: &[Msg], with_stats: bool) -> Value {
        let mut v = json!({ "id": self.id, "kind": self.kind, "label": self.label });
        if let Some((y, m, d)) = self.date {
            v["year"] = json!(y);
            if m > 0 {
                v["month"] = json!(m);
            }
            if let Some(d) = d {
                v["day"] = json!(d);
            }
        }
        if with_stats {
            v["detail"] = json!(self.detail);
            v["count"] = json!(self.members.len());
            v["unread"] = json!(self.members.iter().filter(|&&i| !msgs[i].seen).count());
            v["lastMs"] = json!(self.members.iter().map(|&i| msgs[i].date_ms).max());
        }
        v
    }
}

fn newest_first(groups: &mut [Group], msgs: &[Msg]) {
    let last = |g: &Group| g.members.iter().map(|&i| msgs[i].date_ms).max().unwrap_or(i64::MIN);
    groups.sort_by(|a, b| last(b).cmp(&last(a)).then_with(|| a.id.cmp(&b.id)));
}

fn by_sender(members: &[usize], msgs: &[Msg]) -> Vec<Group> {
    let mut map: HashMap<String, (Vec<usize>, BTreeMap<String, usize>)> = HashMap::new();
    for &i in members {
        let m = &msgs[i];
        let key = m.address.trim().to_lowercase();
        let e = map.entry(key).or_default();
        e.0.push(i);
        if !m.name.trim().is_empty() {
            *e.1.entry(m.name.trim().to_string()).or_default() += 1;
        }
    }
    let mut out: Vec<Group> = map
        .into_iter()
        .map(|(address, (members, names))| {
            let name = names.iter().max_by(|a, b| a.1.cmp(b.1).then_with(|| b.0.cmp(a.0))).map(|(n, _)| n.clone());
            Group {
                id: format!("s:{address}"),
                kind: "sender",
                label: name.clone().unwrap_or_else(|| address.clone()),
                detail: if name.is_some() { address } else { String::new() },
                date: None,
                members,
            }
        })
        .collect();
    newest_first(&mut out, msgs);
    out
}

fn by_conversation(members: &[usize], msgs: &[Msg]) -> Vec<Group> {
    let mut map: HashMap<String, (String, Vec<usize>)> = HashMap::new();
    for &i in members {
        let subject = crate::keywords::base_subject(&msgs[i].subject);
        let e = map.entry(subject.to_lowercase()).or_insert_with(|| (subject.to_string(), Vec::new()));
        e.1.push(i);
    }
    let mut out: Vec<Group> = map
        .into_iter()
        .map(|(key, (subject, members))| Group { id: format!("c:{key}"), kind: "conversation", label: subject, detail: String::new(), date: None, members })
        .collect();
    newest_first(&mut out, msgs);
    out
}

/// One date level: years, a year's months, or a month's days.
fn by_date(members: &[usize], msgs: &[Msg], level: usize, tz: i64) -> Vec<Group> {
    let mut map: BTreeMap<(i64, u32, u32), Vec<usize>> = BTreeMap::new();
    for &i in members {
        let (y, m, d) = civil(msgs[i].date_ms, tz);
        let key = match level {
            0 => (y, 0, 0),
            1 => (y, m, 0),
            _ => (y, m, d),
        };
        map.entry(key).or_default().push(i);
    }
    map.into_iter()
        .rev()
        .map(|((y, m, d), members)| {
            let (id, kind, date) = match level {
                0 => (format!("y:{y}"), "year", (y, 0, None)),
                1 => (format!("m:{y}-{m:02}"), "month", (y, m, None)),
                _ => (format!("d:{y}-{m:02}-{d:02}"), "day", (y, m, Some(d))),
            };
            Group { id, kind, label: String::new(), detail: String::new(), date: Some(date), members }
        })
        .collect()
}

pub(crate) fn browse(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    if !["date", "sender", "conversation"].contains(&p.grouping.as_str()) {
        return Err(RpcError::Invalid("grouping is date, sender or conversation".into()));
    }
    let date_levels = if p.date_depth.as_deref() == Some("day") { 3 } else { 2 };
    let hide = crate::db::lock(&engine.shared().view_hide).clone();
    let hidden = hide.as_ref().and_then(|h| h.get(&(p.account_id.clone(), p.folder.clone()))).cloned();
    let msgs: Vec<Msg> = engine
        .read(|c| {
            let mut st = c.prepare(&format!(
                "SELECT uid, subject, from_name, from_address, date_ms, COALESCE(local_seen, seen) FROM messages WHERE {LISTED}"
            ))?;
            let rows = st.query_map((&p.account_id, &p.folder), |r| {
                Ok(Msg { uid: r.get(0)?, subject: r.get(1)?, name: r.get(2)?, address: r.get(3)?, date_ms: r.get(4)?, seen: r.get::<_, i64>(5)? != 0 })
            })?;
            rows.collect::<rusqlite::Result<Vec<Msg>>>()
        })
        .map_err(|e| RpcError::Internal(e.to_string()))?
        .into_iter()
        .filter(|m| !hidden.as_ref().is_some_and(|h| h.contains(&m.uid)))
        .collect();

    // The levels, top down: what each depth groups by, `None` where the messages are.
    let level_of = |depth: usize, members: &[usize]| -> Option<Vec<Group>> {
        match p.grouping.as_str() {
            "sender" if depth == 0 => Some(by_sender(members, &msgs)),
            "date" | "conversation" if depth < date_levels => Some(by_date(members, &msgs, depth, p.tz_offset_min)),
            "conversation" if depth == date_levels => Some(by_conversation(members, &msgs)),
            _ => None,
        }
    };
    let mut members: Vec<usize> = (0..msgs.len()).collect();
    let mut path = Vec::new();
    let mut crumbs = Vec::new();
    let mut groups = level_of(0, &members);
    for id in &p.path {
        let Some(found) = groups.as_ref().and_then(|g| g.iter().find(|g| &g.id == id)).cloned() else { break };
        crumbs.push(found.json(&msgs, false));
        path.push(found.id.clone());
        members = found.members;
        groups = level_of(path.len(), &members);
    }
    let rows: Vec<Value> = match &groups {
        Some(_) => Vec::new(),
        None => {
            let mut uids: Vec<(i64, i64)> = members.iter().map(|&i| (msgs[i].date_ms, msgs[i].uid)).collect();
            uids.sort_by(|a, b| b.cmp(a));
            uids.truncate(ROW_CAP);
            engine
                .read(|c| {
                    let mut st = c.prepare_cached(&format!("SELECT {ROW_COLUMNS} FROM messages WHERE {LISTED} AND uid = ?3"))?;
                    let mut out = Vec::with_capacity(uids.len());
                    for (_, uid) in &uids {
                        if let Some(row) = rusqlite::OptionalExtension::optional(st.query_row((&p.account_id, &p.folder, uid), crate::rpc::row_json))? {
                            out.push(row);
                        }
                    }
                    Ok(out)
                })
                .map_err(|e| RpcError::Internal(e.to_string()))?
        }
    };
    let groups: Vec<Value> = groups.unwrap_or_default().iter().map(|g| g.json(&msgs, true)).collect();
    Ok(json!({ "path": path, "crumbs": crumbs, "groups": groups, "rows": rows }))
}

#[cfg(test)]
mod tests {
    use super::civil;

    #[test]
    fn local_days() {
        assert_eq!(civil(0, 0), (1970, 1, 1));
        // 1970-01-01 00:30 UTC is still 31 December an hour west.
        assert_eq!(civil(30 * 60_000, 60), (1969, 12, 31));
        assert_eq!(civil(1_767_225_600_000, 0), (2026, 1, 1));
    }
}
