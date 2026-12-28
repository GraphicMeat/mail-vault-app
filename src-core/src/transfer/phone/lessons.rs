//! The computer's MailVault lessons in the phone's code: those it delivered, with the day each
//! came, read or not, deleted or not. The phone has fewer lessons under numbers of its own, so the
//! app sends the phone's number of each (`numbers`); one the phone lacks stays behind.
use crate::lifecycle_mail::{Row, Store, TIP};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneLessons {
    /// The day the daily lessons count from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    /// The quiz at the end was finished.
    #[serde(default)]
    pub done: bool,
    /// Under the phone's numbers, deleted ones too (the phone must not deliver them again).
    #[serde(default)]
    pub rows: Vec<Row>,
}

impl PhoneLessons {
    /// From the app's `lessons` param (`{startedAt, done, numbers: [phone number or null, by the
    /// computer's number from 1]}`) and what the daemon delivered. None from an older app, and
    /// when the lessons never started here.
    pub fn from_desktop(v: Option<&Value>, store: &Store) -> Option<PhoneLessons> {
        let v = v?;
        let numbers = v["numbers"].as_array()?;
        let rows: Vec<Row> = store
            .rows
            .iter()
            .filter(|r| r.kind == TIP)
            .filter_map(|r| {
                let here = r.tip_number()? as usize;
                let there = numbers.get(here.checked_sub(1)?)?.as_u64()?;
                Some(Row { id: format!("{TIP}:{there}"), ..r.clone() })
            })
            .collect();
        let started_at = v["startedAt"].as_i64();
        (started_at.is_some() || !rows.is_empty()).then(|| PhoneLessons { started_at, done: v["done"] == true, rows })
    }
}
