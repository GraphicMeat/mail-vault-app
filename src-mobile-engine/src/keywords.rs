//! `mobile.views.keywords` and `mobile.views.keywordDetail`: desktop's view builder on the phone
//! (src/mobile/ViewBuilder.jsx; desktop `views.keywords` / `views.keyword_detail`). The open
//! message's distinctive terms, ranked against how much of the phone's mail uses them (core
//! `search_index::keywords`, the same rules as desktop), and for one term who sends it and about
//! what, from the phone's search index.
//!
//! - `mobile.views.keywords {accountId, folder, uid}` -> `{available, keywords: [{term, kind, tf,
//!   df}]}`: `kind` identifier (at most 6), phrase (6) or word (15), each best first. The text is
//!   the message's subject and the body the phone holds (none read yet: the subject alone). No
//!   search index: `available: false`.
//! - `mobile.views.keywordDetail {term, accountId?}` -> `{available, total, senders: [{name,
//!   address, count}], subjects: [{subject, sender, count}]}`: ten of each, most first, read from
//!   the first 2000 hits.
use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use mailvault_core::search_index::{self, keywords as kw, query, text};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

const CANDIDATES: usize = 150;
const WORDS_KEPT: usize = 15;
const IDENTIFIERS_KEPT: usize = 6;
const PHRASES_KEPT: usize = 6;
const DETAIL_HITS: usize = 2000;
const DETAIL_TOP: usize = 10;

fn internal(e: impl std::fmt::Display) -> RpcError {
    RpcError::Internal(e.to_string())
}

/// How many indexed messages hold `term`, counting no further than `cap` (core's FTS tables).
fn doc_count(c: &Connection, term: &str, cap: Option<u64>) -> Result<u64, String> {
    let (sql, needle) = if term.chars().count() >= 3 {
        ("SELECT count(*) FROM (SELECT 1 FROM msg_fts WHERE msg_fts MATCH ?1 LIMIT ?2)", query::fts_string(term))
    } else if term.chars().any(text::is_cjk) {
        ("SELECT count(*) FROM (SELECT 1 FROM msg_cjk WHERE msg_cjk MATCH ?1 LIMIT ?2)", query::fts_string(&text::cjk_units(term)))
    } else {
        return Ok(0);
    };
    let limit: i64 = cap.map_or(-1, |cap| i64::try_from(cap).unwrap_or(i64::MAX));
    c.prepare_cached(sql)
        .and_then(|mut st| st.query_row(rusqlite::params![needle, limit], |r| r.get::<_, i64>(0)))
        .map(|n| n.max(0) as u64)
        .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeywordsParams {
    account_id: String,
    folder: String,
    uid: u32,
}

pub(crate) fn keywords(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: KeywordsParams = parse(params)?;
    let shared = engine.shared();
    let row: Option<(Option<String>, Option<String>, Option<String>)> = shared
        .read(|c| {
            c.query_row(
                "SELECT m.subject, b.html, b.text FROM messages m
                 LEFT JOIN bodies b ON b.account_id = m.account_id AND b.folder = m.folder AND b.uid = m.uid
                 WHERE m.account_id = ?1 AND m.folder = ?2 AND m.uid = ?3",
                (&p.account_id, &p.folder, p.uid),
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
        })
        .map_err(internal)?;
    let Some((subject, html, text_part)) = row else {
        return Err(RpcError::Invalid("no such message".into()));
    };
    let subject = subject.unwrap_or_default();
    let body = match text_part.filter(|t| !t.trim().is_empty()) {
        Some(t) => t,
        None => html.as_deref().map(text::html_to_text).unwrap_or_default(),
    };
    let unavailable = json!({ "available": false, "keywords": [] });
    let guard = search_index::lock(&shared.search.conn);
    let Some(c) = guard.as_ref() else { return Ok(unavailable) };
    let Ok(total) = c.query_row("SELECT count(*) FROM messages", [], |r| r.get::<_, i64>(0)).map(|n| n.max(0) as u64) else {
        return Ok(unavailable);
    };
    let cap = kw::df_cap(total);
    let all = format!("{subject}\n{body}");
    let mut out = Vec::new();
    for (kind, keep, cands) in [
        ("identifier", IDENTIFIERS_KEPT, kw::identifiers(&all, CANDIDATES)),
        ("phrase", PHRASES_KEPT, kw::phrases(&all, CANDIDATES)),
        ("word", WORDS_KEPT, kw::candidates(&subject, &body, CANDIDATES)),
    ] {
        // A message not indexed yet keeps words the index has not seen.
        let ranked = match kw::rank(cands, total, |term| doc_count(c, term, cap), keep, false) {
            Ok(r) => r,
            Err(_) => return Ok(unavailable),
        };
        for k in ranked {
            out.push(json!({ "term": k.term, "kind": kind, "tf": k.tf, "df": k.df }));
        }
    }
    Ok(json!({ "available": true, "keywords": out }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DetailParams {
    term: String,
    #[serde(default)]
    account_id: Option<String>,
}

/// A subject without its reply and forward prefixes (`Re: Fwd: re:`).
pub(crate) fn base_subject(subject: &str) -> &str {
    let mut rest = subject.trim();
    loop {
        let Some(colon) = rest.find(':').filter(|&at| at <= 4) else { return rest };
        if !matches!(rest[..colon].trim().to_ascii_lowercase().as_str(), "re" | "fw" | "fwd") {
            return rest;
        }
        rest = rest[colon + 1..].trim_start();
    }
}

fn most_frequent(counts: &BTreeMap<String, u64>) -> Option<&String> {
    counts.iter().fold(None, |best: Option<(&String, u64)>, (key, &n)| match best {
        Some((_, top)) if top >= n => best,
        _ => Some((key, n)),
    })
    .map(|(key, _)| key)
}

pub(crate) fn detail(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: DetailParams = parse(params)?;
    let term = p.term.trim();
    if term.is_empty() {
        return Err(RpcError::Invalid("term is empty".into()));
    }
    let mut folders = crate::search::folder_paths(engine)?;
    if let Some(a) = &p.account_id {
        folders.retain(|(account, _)| account == a);
    }
    let mut accounts: Vec<String> = folders.iter().map(|(a, _)| a.clone()).collect();
    accounts.sort();
    accounts.dedup();
    let none = |available: bool| json!({ "available": available, "total": 0, "senders": [], "subjects": [] });
    if accounts.is_empty() {
        return Ok(none(true));
    }
    let req = query::SearchRequest {
        account_id: accounts[0].clone(),
        account_ids: if accounts.len() > 1 { accounts.clone() } else { Vec::new() },
        query: term.to_string(),
        limit: Some(DETAIL_HITS),
        ..Default::default()
    };
    let page = {
        let guard = search_index::lock(&engine.shared().search.conn);
        let Some(c) = guard.as_ref() else { return Ok(none(false)) };
        match query::search(c, &req) {
            Ok(page) => page,
            Err(_) => return Ok(none(false)),
        }
    };
    let mut senders: HashMap<String, (u64, BTreeMap<String, u64>)> = HashMap::new();
    let mut subjects: HashMap<String, (String, u64, BTreeMap<String, u64>)> = HashMap::new();
    // The index stores no list row: who and what come from mobile.db.
    for row in crate::search::join_back(engine, &folders, &page.hits)? {
        let address = row.get("fromAddress").and_then(Value::as_str).unwrap_or("").trim().to_lowercase();
        let name = row.get("fromName").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if !address.is_empty() {
            let e = senders.entry(address.clone()).or_default();
            e.0 += 1;
            if !name.is_empty() {
                *e.1.entry(name).or_default() += 1;
            }
        }
        let subject = base_subject(row.get("subject").and_then(Value::as_str).unwrap_or(""));
        if !subject.is_empty() {
            let e = subjects.entry(subject.to_lowercase()).or_insert_with(|| (subject.to_string(), 0, BTreeMap::new()));
            e.1 += 1;
            if !address.is_empty() {
                *e.2.entry(address).or_default() += 1;
            }
        }
    }
    let shown = |address: &str| senders.get(address).and_then(|(_, n)| most_frequent(n)).cloned().unwrap_or_else(|| address.to_string());
    let mut top: Vec<_> = senders.iter().collect();
    top.sort_by(|a, b| b.1 .0.cmp(&a.1 .0).then_with(|| a.0.cmp(b.0)));
    let sender_rows: Vec<Value> = top
        .into_iter()
        .take(DETAIL_TOP)
        .map(|(address, (count, names))| json!({ "name": most_frequent(names).cloned().unwrap_or_default(), "address": address, "count": count }))
        .collect();
    let mut tops: Vec<_> = subjects.iter().collect();
    tops.sort_by(|a, b| b.1 .1.cmp(&a.1 .1).then_with(|| a.0.cmp(b.0)));
    let subject_rows: Vec<Value> = tops
        .into_iter()
        .take(DETAIL_TOP)
        .map(|(_, (text, count, by))| json!({ "subject": text, "sender": most_frequent(by).map(|a| shown(a)).unwrap_or_default(), "count": count }))
        .collect();
    Ok(json!({ "available": true, "total": page.total, "senders": sender_rows, "subjects": subject_rows }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reply_prefixes_leave_the_subject() {
        assert_eq!(base_subject("Re: Fwd: re: Invoice 42"), "Invoice 42");
        assert_eq!(base_subject("Meeting: Monday"), "Meeting: Monday");
    }
}
