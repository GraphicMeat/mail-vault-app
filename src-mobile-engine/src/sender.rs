//! `mobile.sender.insights {address}`: desktop's sender insights panel (SenderInsightsPanel.jsx,
//! useSenderInsights.js) over the mail the phone holds, every account: how many messages came from
//! the address and went to it (rows in a Sent folder whose To names it), the first and last of
//! them, the three commonest subjects, and the accounts it was seen in.
//!
//! -> `{received, sent, total, firstMs, lastMs, perMonth, topSubjects: [..], accounts: [email..]}`;
//! `total` 0 when the phone holds nothing of the address. `perMonth` is desktop's frequency:
//! messages per 30.44-day month over the span, 0 when under one a month or a single message.

use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    address: String,
}

const MONTH_MS: f64 = 1000.0 * 60.0 * 60.0 * 24.0 * 30.44;

pub(crate) fn sent_folders(c: &Connection) -> rusqlite::Result<HashSet<(String, String)>> {
    let mut out = HashSet::new();
    let mut st = c.prepare_cached("SELECT account_id, path, special_use FROM folders")?;
    for f in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?)))? {
        let (account, path, special) = f?;
        let sent = special.as_deref().is_some_and(|s| s.eq_ignore_ascii_case("\\Sent"));
        if sent || (special.is_none() && path.eq_ignore_ascii_case("sent")) {
            out.insert((account, path));
        }
    }
    let mut st = c.prepare_cached("SELECT id FROM accounts")?;
    let accounts = st.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for account in accounts {
        if let Some(picked) = crate::account_settings::sent_folder_in(c, &account)? {
            out.insert((account, picked));
        }
    }
    Ok(out)
}

fn names(to_json: &str, target: &str) -> bool {
    serde_json::from_str::<Value>(to_json)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .any(|a| a["address"].as_str().is_some_and(|s| s.trim().eq_ignore_ascii_case(target)))
}

pub(crate) fn insights_in(c: &Connection, address: &str) -> rusqlite::Result<Value> {
    let target = address.trim().trim_start_matches('<').trim_end_matches('>').to_lowercase();
    let sent_paths = sent_folders(c)?;
    let emails: HashMap<String, String> = {
        let mut st = c.prepare_cached("SELECT id, email FROM accounts")?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter().collect()
    };
    let (mut received, mut sent) = (0i64, 0i64);
    let (mut first, mut last): (Option<i64>, Option<i64>) = (None, None);
    let mut subjects: HashMap<String, i64> = HashMap::new();
    let mut accounts: Vec<String> = Vec::new();
    let mut st = c.prepare_cached(
        "SELECT account_id, folder, lower(trim(from_address)), to_json, subject, date_ms FROM messages
         WHERE COALESCE(local_deleted, 0) = 0",
    )?;
    let rows = st.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, i64>(5)?))
    })?;
    for row in rows {
        let (account, folder, from, to, subject, date) = row?;
        let in_sent = sent_paths.contains(&(account.clone(), folder));
        let hit = if in_sent && names(&to, &target) {
            sent += 1;
            true
        } else if !in_sent && from == target {
            received += 1;
            true
        } else {
            false
        };
        if !hit {
            continue;
        }
        if date > 0 {
            first = Some(first.map_or(date, |f| f.min(date)));
            last = Some(last.map_or(date, |l| l.max(date)));
        }
        let subject = subject.trim();
        if !subject.is_empty() {
            *subjects.entry(subject.to_string()).or_default() += 1;
        }
        let email = emails.get(&account).cloned().unwrap_or(account);
        if !accounts.contains(&email) {
            accounts.push(email);
        }
    }
    let total = received + sent;
    let per_month = match (first, last) {
        (Some(f), Some(l)) if total > 1 => {
            let rate = total as f64 / ((l - f) as f64 / MONTH_MS).max(1.0);
            if rate < 1.0 { 0 } else { rate.round() as i64 }
        }
        _ => 0,
    };
    let mut top: Vec<(String, i64)> = subjects.into_iter().collect();
    top.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let top: Vec<String> = top.into_iter().take(3).map(|(s, _)| s).collect();
    accounts.sort();
    Ok(json!({
        "received": received, "sent": sent, "total": total, "firstMs": first, "lastMs": last,
        "perMonth": per_month, "topSubjects": top, "accounts": accounts,
    }))
}

pub(crate) fn insights(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: Params = parse(params)?;
    engine.shared().read(|c| insights_in(c, &p.address)).map_err(|e| RpcError::Internal(e.to_string()))
}

/// `mobile.message.verifySender {from, replyTo, returnPath, authenticationResults, dkimSignature}`
/// -> core's verdict, the daemon's `message.verify_sender`: the sender shield of the phone's
/// desktop UI (`services/senderVerdict.js`).
pub(crate) fn verify(_: &Engine, params: Value) -> Result<Value, RpcError> {
    serde_json::to_value(mailvault_core::sender_check::verify_sender(&params)).map_err(|e| RpcError::Internal(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn engine() -> (tempfile::TempDir, Engine) {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        (tmp, e)
    }

    fn put(c: &Connection, account: &str, folder: &str, uid: i64, from: &str, to: &str, subject: &str, date: i64) {
        c.execute(
            "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, to_json)
             VALUES (?1, ?2, ?3, ?4, '', ?5, ?6, '', 1, 0, 0, ?7)",
            (account, folder, uid, subject, from, date, format!("[{{\"name\":\"\",\"address\":\"{to}\"}}]")),
        )
        .unwrap();
    }

    /// Desktop's sender shield on the phone (`message.verify_sender` in the phone's desktop UI):
    /// core's verdict over the header fields the app holds, the same answer the daemon gives.
    #[test]
    fn verifies_the_sender_like_the_desktop_daemon() {
        let (_tmp, e) = engine();
        let fields = json!({ "from": { "name": "S", "address": "s@x.example" }, "replyTo": null, "returnPath": null,
            "authenticationResults": "mx.example; spf=pass smtp.mailfrom=x.example; dkim=pass header.d=x.example; dmarc=pass header.from=x.example", "dkimSignature": null });
        let v = e.rpc("mobile.message.verifySender", fields.clone()).unwrap();
        assert_eq!(v, serde_json::to_value(mailvault_core::sender_check::verify_sender(&fields)).unwrap());
        assert_ne!(v["status"], "none", "{v}");
    }

    #[test]
    fn counts_received_and_sent_mail_with_dates_subjects_and_accounts() {
        let (_tmp, e) = engine();
        let day = 86_400_000i64;
        e.write(|c| {
            c.execute(
                "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
                 VALUES ('a1', 'me@home.test', '', 'h', 993, 'tls', 0), ('a2', 'me@work.test', '', 'h', 993, 'tls', 0)",
                [],
            )?;
            c.execute("INSERT INTO folders (account_id, path, name, special_use) VALUES ('a1', 'INBOX', 'Inbox', NULL), ('a1', 'Sent Items', 'Sent Items', '\\Sent'), ('a2', 'INBOX', 'Inbox', NULL)", [])?;
            put(c, "a1", "INBOX", 1, "Ada@Example.test", "me@home.test", "Invoice", 10 * day);
            put(c, "a1", "INBOX", 2, "ada@example.test", "me@home.test", "Invoice", 40 * day);
            put(c, "a2", "INBOX", 3, "ada@example.test", "me@work.test", "Lunch", 70 * day);
            put(c, "a1", "Sent Items", 4, "me@home.test", "ada@example.test", "Re: Invoice", 71 * day);
            put(c, "a1", "INBOX", 5, "bob@example.test", "me@home.test", "Other", 80 * day);
            Ok(())
        })
        .unwrap();
        let v = e.rpc("mobile.sender.insights", json!({ "address": "ADA@example.test" })).unwrap();
        assert_eq!(v["received"], 3, "{v}");
        assert_eq!(v["sent"], 1, "{v}");
        assert_eq!(v["total"], 4);
        assert_eq!(v["firstMs"], 10 * day);
        assert_eq!(v["lastMs"], 71 * day);
        assert_eq!(v["perMonth"], 2, "4 messages over ~2 months");
        assert_eq!(v["topSubjects"][0], "Invoice");
        assert_eq!(v["topSubjects"].as_array().unwrap().len(), 3);
        assert_eq!(v["accounts"].as_array().unwrap().len(), 2, "{v}");
    }

    #[test]
    fn an_unknown_address_has_nothing() {
        let (_tmp, e) = engine();
        let v = e.rpc("mobile.sender.insights", json!({ "address": "nobody@example.test" })).unwrap();
        assert_eq!(v["total"], 0);
        assert_eq!(v["firstMs"], Value::Null);
        assert_eq!(v["topSubjects"], json!([]));
    }
}
