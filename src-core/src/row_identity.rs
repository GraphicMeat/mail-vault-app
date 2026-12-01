//! Row identity: every email row the daemon hands the app names its message.
//!
//! A uid names a message only inside one folder of one account, and a delete
//! has to prove the message it removes. So each row carries, under fixed
//! camelCase keys: `accountId`, `mailbox`, `uid`, `messageId` (always present,
//! `null` when the mail has none) and exactly one of
//!
//! - `nativeIdentity`: the folder generation the row was read under (server
//!   rows), or `null` with `identityPending: true` when the folder has none
//!   yet (never synced, such as Gmail's All Mail, or a vault copy whose
//!   generation is unknown): the delete path then proves the folder live;
//! - `localIdentity`: `{source, staged}` for a message with no server copy
//!   (`source: "local-only"`, or a send still staged here).
//!
//! The legacy `_accountId`/`_mailbox` mirrors stay populated.
//!
//! The identity keys are stamped at READ time and never stored: a folder's
//! generation changes with its UIDVALIDITY, so `strip_volatile` takes them off
//! every row before a write.

use crate::imap::NativeHeaderIdentity;
use serde_json::{json, Map, Value};

/// Keys a write must never persist (they go stale with the folder).
pub const VOLATILE_KEYS: [&str; 5] = ["nativeIdentity", "localIdentity", "identityPending", "_nativeIdentity", "_nativeExpectedIdentity"];

/// Remove the read-time identity keys from a row about to be stored.
pub fn strip_volatile(row: &mut Value) {
    if let Some(object) = row.as_object_mut() {
        for key in VOLATILE_KEYS {
            object.remove(key);
        }
    }
}

/// A message with no server copy: composed here and still staged, or kept
/// only on this machine.
pub fn is_local_row(row: &Map<String, Value>) -> bool {
    row.get("source").and_then(Value::as_str) == Some("local-only") || row.get("_localStaged").and_then(Value::as_bool) == Some(true)
}

fn own_account(row: &Map<String, Value>) -> Option<&str> {
    ["accountId", "_accountId"].iter().find_map(|key| row.get(*key).and_then(Value::as_str).filter(|s| !s.is_empty()))
}

/// The row's Message-ID as stored, whichever spelling it was written under.
pub fn message_id_of(row: &Map<String, Value>) -> Option<&str> {
    ["messageId", "message_id"].iter().find_map(|key| row.get(*key).and_then(Value::as_str))
}

/// Stamp `row` as a message of `account`'s `mailbox`. `native` is the folder
/// generation it was read under (`None` when unknown). A row that already
/// names another account is left untouched and refused: a row is never moved
/// to an account it did not come from.
pub fn stamp(row: &mut Value, account: &str, mailbox: &str, native: Option<&NativeHeaderIdentity>) -> Result<(), String> {
    let object = row.as_object_mut().ok_or("row_identity: row is not an object")?;
    if let Some(own) = own_account(object).filter(|own| *own != account) {
        let error = format!("row_identity: row of account {own} offered as {account}");
        tracing::warn!("{error}");
        return Err(error);
    }
    let message_id = message_id_of(object).map(str::to_owned);
    object.insert("accountId".into(), account.into());
    object.insert("_accountId".into(), account.into());
    object.insert("mailbox".into(), mailbox.into());
    object.insert("_mailbox".into(), mailbox.into());
    object.insert("messageId".into(), message_id.map_or(Value::Null, Value::String));
    if is_local_row(object) {
        let source = object.get("source").and_then(Value::as_str).map(str::to_owned);
        let staged = object.get("_localStaged").and_then(Value::as_bool) == Some(true);
        object.remove("nativeIdentity");
        object.remove("identityPending");
        object.insert("localIdentity".into(), json!({ "source": source, "staged": staged }));
        return Ok(());
    }
    object.remove("localIdentity");
    match native.filter(|n| n.account_id == account && n.mailbox == mailbox && !n.origin_hash.is_empty() && n.uid_validity != Some(0)) {
        Some(identity) => {
            object.insert("nativeIdentity".into(), serde_json::to_value(identity).map_err(|e| e.to_string())?);
            object.remove("identityPending");
        }
        None => {
            object.insert("nativeIdentity".into(), Value::Null);
            object.insert("identityPending".into(), Value::Bool(true));
        }
    }
    Ok(())
}

/// `stamp` every row of a batch; a refused row is left as it was (and logged).
pub fn stamp_all(rows: &mut [Value], account: &str, mailbox: &str, native: Option<&NativeHeaderIdentity>) {
    for row in rows {
        let _ = stamp(row, account, mailbox, native);
    }
}

/// The folder generation a header envelope (or a header-cache meta) records,
/// read leniently: anything that is not a valid generation of exactly this
/// folder is none, so a damaged meta marks rows pending instead of failing a
/// list read that works today.
pub fn envelope_identity(envelope: &Value, account: &str, mailbox: &str) -> Option<NativeHeaderIdentity> {
    let identity: NativeHeaderIdentity = serde_json::from_value(envelope.get("nativeIdentity").filter(|v| !v.is_null())?.clone()).ok()?;
    (identity.account_id == account && identity.mailbox == mailbox && !identity.origin_hash.is_empty() && identity.uid_validity != Some(0))
        .then_some(identity)
}

/// Stamp every row of a header envelope (`{..meta, emails: [..]}`) with the
/// generation the envelope itself records. The envelope's other keys are
/// left as they are.
pub fn stamp_envelope(envelope: &mut Value, account: &str, mailbox: &str) {
    let identity = envelope_identity(envelope, account, mailbox);
    if let Some(rows) = envelope.get_mut("emails").and_then(Value::as_array_mut) {
        stamp_all(rows, account, mailbox, identity.as_ref());
    }
}

/// `stamp_envelope` over an envelope's JSON text; text that is not an
/// envelope comes back as it was.
pub fn stamp_envelope_text(text: String, account: &str, mailbox: &str) -> String {
    let Ok(mut envelope) = serde_json::from_str::<Value>(&text) else { return text };
    if !envelope.get("emails").is_some_and(Value::is_array) { return text; }
    stamp_envelope(&mut envelope, account, mailbox);
    serde_json::to_string(&envelope).unwrap_or(text)
}

/// The four stored identity fields a write puts on a row (the volatile ones
/// go): `accountId`, `mailbox`, `uid` (kept as given) and `messageId` (from
/// either spelling, `null` when none).
pub fn stored_fields(row: &mut Value, account: &str, mailbox: &str) {
    strip_volatile(row);
    let Some(object) = row.as_object_mut() else { return };
    let message_id = message_id_of(object).map(str::to_owned);
    object.insert("accountId".into(), account.into());
    object.insert("mailbox".into(), mailbox.into());
    object.insert("messageId".into(), message_id.map_or(Value::Null, Value::String));
}

/// Does `row` carry everything a delete needs to name its message?
pub fn is_complete(row: &Value) -> bool {
    let Some(object) = row.as_object() else { return false };
    let text = |key: &str| object.get(key).and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    let uid = object.get("uid").and_then(Value::as_u64).is_some_and(|u| u > 0 && u <= u64::from(u32::MAX));
    let message_id = object.get("messageId").is_some_and(|v| v.is_null() || v.is_string());
    let native = object.get("nativeIdentity").is_some_and(|v| v.is_object())
        || (object.get("nativeIdentity").is_some_and(Value::is_null) && object.get("identityPending").and_then(Value::as_bool) == Some(true));
    let local = object.get("localIdentity").is_some_and(Value::is_object);
    text("accountId") && text("mailbox") && uid && message_id && (native ^ local)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(account: &str, mailbox: &str) -> NativeHeaderIdentity {
        NativeHeaderIdentity { account_id: account.into(), mailbox: mailbox.into(), uid_validity: Some(9), origin_hash: "o".into(), jmap_mailbox_id: None }
    }

    #[test]
    fn a_server_row_gets_its_folder_and_generation() {
        let mut row = json!({"uid": 7, "messageId": "<a@b>", "subject": "s"});
        stamp(&mut row, "acc", "INBOX", Some(&identity("acc", "INBOX"))).unwrap();
        assert_eq!(row["accountId"], "acc");
        assert_eq!(row["_accountId"], "acc");
        assert_eq!(row["mailbox"], "INBOX");
        assert_eq!(row["_mailbox"], "INBOX");
        assert_eq!(row["uid"], 7);
        assert_eq!(row["messageId"], "<a@b>");
        assert_eq!(row["nativeIdentity"]["uidValidity"], 9);
        assert_eq!(row["nativeIdentity"]["originHash"], "o");
        assert!(row.get("identityPending").is_none());
        assert!(row.get("localIdentity").is_none());
        assert!(is_complete(&row));
    }

    #[test]
    fn a_local_row_gets_a_local_identity_and_no_native_one() {
        for mut row in [json!({"uid": 3, "source": "local-only"}), json!({"uid": 3, "_localStaged": true, "nativeIdentity": {"x": 1}})] {
            stamp(&mut row, "acc", "Sent", Some(&identity("acc", "Sent"))).unwrap();
            assert!(row.get("nativeIdentity").is_none(), "{row}");
            assert!(row["localIdentity"].is_object(), "{row}");
            assert!(is_complete(&row), "{row}");
        }
        let mut staged = json!({"uid": 3, "_localStaged": true});
        stamp(&mut staged, "acc", "Sent", None).unwrap();
        assert_eq!(staged["localIdentity"], json!({"source": null, "staged": true}));
    }

    #[test]
    fn a_snake_case_message_id_is_published_camel_case() {
        let mut row = json!({"uid": 4, "message_id": "<s@n>"});
        stamp(&mut row, "acc", "INBOX", None).unwrap();
        assert_eq!(row["messageId"], "<s@n>");
    }

    #[test]
    fn a_missing_message_id_is_a_present_null_and_never_erases_one() {
        let mut row = json!({"uid": 5});
        stamp(&mut row, "acc", "INBOX", None).unwrap();
        assert!(row.as_object().unwrap().contains_key("messageId"));
        assert!(row["messageId"].is_null());
        let mut kept = json!({"uid": 5, "messageId": "<k@k>", "message_id": null});
        stamp(&mut kept, "acc", "INBOX", None).unwrap();
        assert_eq!(kept["messageId"], "<k@k>");
    }

    #[test]
    fn a_folder_with_no_generation_marks_the_row_pending() {
        let mut row = json!({"uid": 6, "messageId": "<p@p>"});
        stamp(&mut row, "acc", "[Gmail]/All Mail", None).unwrap();
        assert!(row["nativeIdentity"].is_null());
        assert_eq!(row["identityPending"], true);
        assert!(is_complete(&row));
        // A generation of another folder is no generation of this one.
        let mut other = json!({"uid": 6});
        stamp(&mut other, "acc", "INBOX", Some(&identity("acc", "Sent"))).unwrap();
        assert_eq!(other["identityPending"], true);
    }

    #[test]
    fn a_row_of_another_account_is_refused_and_left_untouched() {
        let original = json!({"uid": 8, "_accountId": "other", "_mailbox": "INBOX"});
        let mut row = original.clone();
        assert!(stamp(&mut row, "acc", "INBOX", Some(&identity("acc", "INBOX"))).is_err());
        assert_eq!(row, original);
        let mut canonical = json!({"uid": 8, "accountId": "other"});
        assert!(stamp(&mut canonical, "acc", "INBOX", None).is_err());
        let mut same = json!({"uid": 8, "_accountId": "acc"});
        assert!(stamp(&mut same, "acc", "INBOX", None).is_ok());
    }

    #[test]
    fn is_complete_rejects_rows_missing_any_field() {
        let mut full = json!({"uid": 9, "messageId": null});
        stamp(&mut full, "acc", "INBOX", Some(&identity("acc", "INBOX"))).unwrap();
        assert!(is_complete(&full));
        for key in ["accountId", "mailbox", "uid", "messageId", "nativeIdentity"] {
            let mut row = full.clone();
            row.as_object_mut().unwrap().remove(key);
            assert!(!is_complete(&row), "without {key}");
        }
        let mut both = full.clone();
        both["localIdentity"] = json!({"source": null, "staged": false});
        assert!(!is_complete(&both), "native and local at once");
        assert!(!is_complete(&json!({"uid": 1, "accountId": "a", "mailbox": "INBOX", "messageId": null, "nativeIdentity": null})), "null native without pending");
    }

    #[test]
    fn an_envelope_stamps_its_rows_with_its_own_generation_and_a_bad_one_marks_them_pending() {
        let proof = serde_json::to_value(identity("acc", "INBOX")).unwrap();
        let mut envelope = json!({"nativeIdentity": proof, "totalCached": 2, "emails": [{"uid": 1, "messageId": "<a@a>"}, {"uid": 2}]});
        stamp_envelope(&mut envelope, "acc", "INBOX");
        assert_eq!(envelope["totalCached"], 2);
        for row in envelope["emails"].as_array().unwrap() {
            assert!(is_complete(row), "{row}");
            assert_eq!(row["nativeIdentity"], proof);
        }
        for bad in [json!({"accountId": "other", "mailbox": "INBOX", "uidValidity": 9, "originHash": "o"}), json!({"accountId": "acc", "mailbox": "INBOX", "uidValidity": 0, "originHash": "o"}), json!("garbage"), Value::Null] {
            let text = json!({"nativeIdentity": bad, "emails": [{"uid": 1}]}).to_string();
            let stamped: Value = serde_json::from_str(&stamp_envelope_text(text, "acc", "INBOX")).unwrap();
            let row = &stamped["emails"][0];
            assert!(is_complete(row), "{row}");
            assert_eq!(row["identityPending"], true, "{row}");
        }
        assert_eq!(stamp_envelope_text("not json".into(), "acc", "INBOX"), "not json");
    }

    #[test]
    fn stored_fields_write_the_four_and_drop_the_volatile_keys() {
        let mut row = json!({"uid": 4, "message_id": "<s@s>", "nativeIdentity": {}, "_nativeIdentity": {}, "identityPending": true});
        stored_fields(&mut row, "acc", "INBOX");
        assert_eq!(row, json!({"uid": 4, "message_id": "<s@s>", "accountId": "acc", "mailbox": "INBOX", "messageId": "<s@s>"}));
    }

    #[test]
    fn strip_volatile_removes_every_read_time_key() {
        let mut row = json!({"uid": 1, "messageId": "<m@m>"});
        stamp(&mut row, "acc", "INBOX", Some(&identity("acc", "INBOX"))).unwrap();
        row["_nativeIdentity"] = json!({});
        row["_nativeExpectedIdentity"] = json!({});
        row["identityPending"] = json!(true);
        row["localIdentity"] = json!({});
        strip_volatile(&mut row);
        for key in VOLATILE_KEYS {
            assert!(row.get(key).is_none(), "{key}");
        }
        assert_eq!(row["accountId"], "acc");
        assert_eq!(row["messageId"], "<m@m>");
    }
}
