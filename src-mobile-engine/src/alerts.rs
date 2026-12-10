//! The sender verdicts the phone shows, from core's (`mailvault_core::body_scan`), the same checks
//! desktop's daemon runs for its rows (`row_alerts`):
//!
//! - `senderAlert`: a display name dressed as an address (`"red"`) or a domain (`"yellow"`) the
//!   sending address does not belong to, else null. Cheap (two strings), so every list row
//!   carries it (`rpc::row_json`).
//! - `replyToMismatch`: `{fromDomain, replyToAddress, replyToDomain}` when the Reply-To leads to an
//!   unrelated domain, else null. Read from the stored headers (`thread_json`), so only the
//!   viewer's body reply carries it.
//!
//! Desktop shows both only while link safety is on; the engine answers them always and the phone
//! hides them with the same setting.

use mailvault_core::body_scan::{reply_to_mismatch, sender_alert as core_sender_alert};
use serde_json::{json, Value};

fn from(name: &str, address: &str) -> Value {
    json!({ "from": { "name": name, "address": address } })
}

/// `"red"`, `"yellow"` or null for a sender.
pub(crate) fn sender_alert(name: &str, address: &str) -> Value {
    core_sender_alert(&from(name, address)).map_or(Value::Null, |level| Value::String(level.into()))
}

/// `(senderAlert, replyToMismatch)` for a sender and the message's stored headers (`thread_json`,
/// which holds `replyTo` as `[{name, address}]`).
pub(crate) fn header_alerts(name: &str, address: &str, thread: &Value) -> (Value, Value) {
    let mut row = from(name, address);
    if let Some(reply_to) = thread.get("replyTo") {
        row["replyTo"] = reply_to.clone();
    }
    (sender_alert(name, address), reply_to_mismatch(&row).unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_dressed_as_another_address_is_red() {
        assert_eq!(sender_alert("support@paypal.com", "scam@evil.example"), json!("red"));
    }

    #[test]
    fn a_name_dressed_as_another_domain_is_yellow() {
        assert_eq!(sender_alert("paypal.com", "scam@evil.example"), json!("yellow"));
    }

    #[test]
    fn an_honest_sender_has_no_alert() {
        assert_eq!(sender_alert("PayPal", "service@paypal.com"), Value::Null);
        assert_eq!(sender_alert("service@paypal.com", "service@paypal.com"), Value::Null);
        assert_eq!(sender_alert("paypal.com", "news@mail.paypal.com"), Value::Null, "a subdomain is the same sender");
        assert_eq!(sender_alert("", ""), Value::Null);
    }

    #[test]
    fn a_reply_to_on_an_unrelated_domain_is_named() {
        let thread = json!({ "replyTo": [{ "name": "", "address": "refunds@other.example" }] });
        let (sender, reply) = header_alerts("Bank", "alerts@bank.test", &thread);
        assert_eq!(sender, Value::Null);
        assert_eq!(reply, json!({ "fromDomain": "bank.test", "replyToAddress": "refunds@other.example", "replyToDomain": "other.example" }));
    }

    #[test]
    fn a_reply_to_on_the_same_or_a_related_domain_is_fine() {
        let same = json!({ "replyTo": [{ "address": "help@bank.test" }] });
        assert_eq!(header_alerts("Bank", "alerts@bank.test", &same).1, Value::Null);
        let sub = json!({ "replyTo": [{ "address": "help@support.bank.test" }] });
        assert_eq!(header_alerts("Bank", "alerts@bank.test", &sub).1, Value::Null);
        assert_eq!(header_alerts("Bank", "alerts@bank.test", &json!({})).1, Value::Null, "no Reply-To");
    }
}
