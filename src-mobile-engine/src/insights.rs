//! `mobile.insights.*`: desktop's Insights (components/insights/, daemon `insights.*`) on the phone
//! (src/mobile/Insights.jsx). Core's model (`insights_model`, the one desktop's daemon answers
//! from) over the phone's own headers: every listed message of every account, a copy each, with
//! its folder's special use and the account's own addresses (login, send-as, aliases), so sent,
//! received, the automated senders and the date buckets are decided exactly as on desktop.
//!
//! - `mobile.insights.query {query}` -> core `Model::query` (`{totals, senders, days, lanes, ...}`).
//! - `mobile.insights.messages {query, selection}` -> core `Model::messages`.
//!
//! `query` is desktop's (`accountIds`, `startDate`, `endDate`, `timeZone`, `direction`,
//! `senderAddress`, `hideAutomated`, `timelineBucket`, `senderSort`); one core refuses is
//! `INVALID`. The model is built on each call: the phone holds a window of mail, not a vault.
use crate::db::Engine;
use crate::rpc::{parse, RpcError};
use mailvault_core::insights_model::{Builder, Model};
use serde::Deserialize;
use serde_json::{json, Value};

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

/// `ms` as `Date.toISOString` writes it.
fn iso(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000)
}

fn model(engine: &Engine) -> Result<Model, RpcError> {
    engine
        .read(|c| {
            let accounts: Vec<(String, String)> =
                c.prepare("SELECT id, email FROM accounts")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
            let mut own = serde_json::Map::new();
            for (id, _) in &accounts {
                let set = crate::chat::own_addresses(c, id)?;
                own.insert(id.clone(), json!(set.into_iter().collect::<Vec<_>>()));
            }
            let options = json!({
                "accounts": accounts.iter().map(|(id, email)| json!({ "id": id, "email": email })).collect::<Vec<_>>(),
                "ownAddressesByAccount": own,
            });
            let mut builder = Builder::new(&options);
            let mut st = c.prepare(
                "SELECT m.account_id, m.folder, m.uid, f.uid_validity, f.special_use, m.message_id, m.from_name, m.from_address,
                        m.to_json, m.subject, m.date_ms, COALESCE(m.local_seen, m.seen)
                 FROM messages m JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder
                 WHERE COALESCE(m.local_deleted, 0) = 0 AND m.out_of_window_ms IS NULL",
            )?;
            let rows = st.query_map([], |r| {
                let to: Value = serde_json::from_str(&r.get::<_, String>(8)?).unwrap_or_else(|_| json!([]));
                let at = iso(r.get::<_, i64>(10)?);
                Ok(json!({
                    "accountId": r.get::<_, String>(0)?,
                    "mailbox": r.get::<_, String>(1)?,
                    "uid": r.get::<_, i64>(2)?,
                    "uidValidity": r.get::<_, Option<i64>>(3)?.unwrap_or(1),
                    "specialUse": r.get::<_, Option<String>>(4)?,
                    "source": "server-cache",
                    "origin": null,
                    "messageId": r.get::<_, String>(5)?,
                    "from": { "name": r.get::<_, String>(6)?, "address": r.get::<_, String>(7)? },
                    "to": to, "cc": [], "bcc": [],
                    "subject": r.get::<_, String>(9)?,
                    "messageDate": at, "receivedAt": at, "sentAt": null,
                    "dateEvidence": { "received": "imap-internaldate", "sent": "unknown" },
                    "flags": if r.get::<_, i64>(11)? != 0 { json!(["\\Seen"]) } else { json!([]) },
                }))
            })?;
            for row in rows {
                builder.push(&row?);
            }
            Ok(builder.finish())
        })
        .map_err(internal)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct QueryParams {
    query: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MessagesParams {
    query: Value,
    selection: Value,
}

pub(crate) fn query(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: QueryParams = parse(params)?;
    model(engine)?.query(&p.query).map_err(|_| RpcError::Invalid("the query is not one Insights takes".into()))
}

pub(crate) fn messages(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: MessagesParams = parse(params)?;
    model(engine)?.messages(&p.query, &p.selection).map_err(|_| RpcError::Invalid("the query or selection is not one Insights takes".into()))
}

#[cfg(test)]
mod tests {
    #[test]
    fn iso_like_javascript() {
        assert_eq!(super::iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(super::iso(1_773_144_000_123), "2026-03-10T12:00:00.123Z");
    }
}
