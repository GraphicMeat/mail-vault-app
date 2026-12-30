//! `mobile.people.*`: core's people store on the phone (desktop's Contacts workspace).

use mailvault_mobile_engine::{Engine, MemorySecrets};
use serde_json::json;
use std::sync::Arc;

#[test]
fn create_find_vip_edit_delete() {
    let tmp = tempfile::tempdir().unwrap();
    let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(MemorySecrets::default())).unwrap();
    assert_eq!(e.rpc("mobile.people.list", json!({})).unwrap(), json!({ "people": [], "total": 0 }));
    let made = e.rpc("mobile.people.create", json!({ "displayName": "Ada Lovelace", "emails": ["ADA@example.test"] })).unwrap();
    let id = made["id"].as_str().unwrap().to_string();
    assert_eq!(made["person"]["emails"][0]["address"], "ada@example.test");
    e.rpc("mobile.people.create", json!({ "displayName": "Bob", "emails": ["bob@example.test"] })).unwrap();

    let found = e.rpc("mobile.people.list", json!({ "query": "ada" })).unwrap();
    assert_eq!(found["total"], 1);
    assert_eq!(found["people"][0]["primaryEmail"], "ada@example.test");

    let vip = e.rpc("mobile.people.update", json!({ "id": id, "patch": { "vip": true, "notes": "Met at the conference" } })).unwrap();
    assert_eq!(vip["person"]["vip"], true);
    let favorites = e.rpc("mobile.people.list", json!({ "vipOnly": true })).unwrap();
    assert_eq!(favorites["total"], 1);
    assert_eq!(e.rpc("mobile.people.get", json!({ "id": id })).unwrap()["person"]["notes"], "Met at the conference");

    e.rpc("mobile.people.delete", json!({ "id": id })).unwrap();
    assert_eq!(e.rpc("mobile.people.list", json!({})).unwrap()["total"], 1);
    assert!(e.rpc("mobile.people.get", json!({ "id": id })).is_err());
    assert!(e.rpc("mobile.people.create", json!({ "displayName": " ", "emails": [] })).is_err());
}

// ── Desktop's Contacts workspace over the phone's own mail (`people.*` of the daemon) ──────────

fn open(dir: &std::path::Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

/// One account `a1` (me@h.io, alias me@alias.io) with an Inbox and a Sent folder:
/// Anna wrote once and got a reply, Bo (a mailing list) wrote twice, Joanna once.
fn seeded() -> (tempfile::TempDir, Engine) {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let c = rusqlite::Connection::open(tmp.path().join("mobile.db")).unwrap();
    c.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
    c.execute(
        "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
         VALUES ('a1', 'me@h.io', 'Me', 'imap.example.test', 993, 'ssl', 1)",
        [],
    )
    .unwrap();
    c.execute("INSERT INTO folders (account_id, path, name, special_use) VALUES ('a1', 'INBOX', 'INBOX', NULL), ('a1', 'Sent', 'Sent', '\\Sent')", []).unwrap();
    let add = |folder: &str, uid: i64, date: i64, from: (&str, &str), to: (&str, &str), subject: &str, automated: bool| {
        let thread = json!({ "cc": [], "replyTo": [], "references": [], "inReplyTo": null, "date": null, "automated": automated });
        c.execute(
            "INSERT INTO messages (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged,
               has_attachments, message_id, to_json, thread_json)
             VALUES ('a1', ?1, ?2, ?3, ?4, ?5, ?6, '', 1, 0, 0, ?7, ?8, ?9)",
            rusqlite::params![
                folder,
                uid,
                subject,
                from.0,
                from.1,
                date,
                format!("<m{uid}@x>"),
                json!([{ "name": to.0, "address": to.1 }]).to_string(),
                thread.to_string()
            ],
        )
        .unwrap();
    };
    add("INBOX", 1, 10, ("Anna Smith", "anna@x.io"), ("Me", "me@h.io"), "Hello", false);
    add("INBOX", 2, 20, ("Bo", "bo@b.io"), ("Me", "me@h.io"), "News 1", true);
    add("INBOX", 3, 30, ("Bo", "bo@b.io"), ("Me", "me@h.io"), "News 2", true);
    add("Sent", 4, 40, ("Me", "me@h.io"), ("Anna", "anna@x.io"), "Re: Hello", false);
    add("INBOX", 5, 5, ("Joanna Doe", "jo@d.io"), ("Me", "me@alias.io"), "Hi", false);
    add("INBOX", 6, 6, ("Me again", "me@alias.io"), ("Me", "me@h.io"), "Note to self", false);
    e.rpc("mobile.accountSettings.set", json!({ "accountId": "a1", "values": { "aliases": [{ "address": "me@alias.io", "name": "" }] } })).unwrap();
    (tmp, e)
}

fn addrs(v: &serde_json::Value) -> Vec<String> {
    v.as_array().unwrap_or(&vec![]).iter().map(|c| c["address"].as_str().unwrap().to_string()).collect()
}

#[test]
fn contacts_search_finds_by_address_or_name_never_the_user() {
    let (_t, e) = seeded();
    let v = e.rpc("mobile.people.contacts.search", json!({ "accountIds": ["a1"], "query": "ann", "boostAccountId": null, "limit": 6 })).unwrap();
    assert_eq!(addrs(&v), ["anna@x.io", "jo@d.io"], "{v}");
    assert_eq!(v[0]["accountIds"], json!(["a1"]), "{v}");
    let mine = e.rpc("mobile.people.contacts.search", json!({ "accountIds": ["a1"], "query": "me" })).unwrap();
    assert_eq!(addrs(&mine), Vec::<String>::new(), "{mine}");
}

#[test]
fn contacts_names_lists_every_name_seen() {
    let (_t, e) = seeded();
    let v = e.rpc("mobile.people.contacts.names", json!({ "accountIds": ["a1"] })).unwrap();
    assert!(v.as_array().is_some_and(|n| n.contains(&json!("Bo")) && n.contains(&json!("Joanna Doe"))), "{v}");
}

#[test]
fn senders_list_every_sender_with_saved_ones_linked() {
    let (_t, e) = seeded();
    let anna = e.rpc("mobile.people.create", json!({ "displayName": "Anna", "emails": ["anna@x.io"] })).unwrap()["id"].clone();
    let v = e.rpc("mobile.people.senders", json!({ "query": null, "sort": "name", "limit": 50, "offset": 0 })).unwrap();
    assert_eq!(v["total"], 3, "{v}");
    assert_eq!(addrs(&v["items"]), ["anna@x.io", "bo@b.io", "jo@d.io"], "{v}");
    assert_eq!(v["items"][0]["personId"], anna, "{v}");
    assert!(v["items"][1]["personId"].is_null(), "{v}");
    assert_eq!(v["items"][1]["received"], 2, "{v}");
}

#[test]
fn stats_count_a_saved_contact_and_an_unsaved_sender() {
    let (_t, e) = seeded();
    let anna = e.rpc("mobile.people.create", json!({ "displayName": "Anna", "emails": ["anna@x.io"] })).unwrap()["id"].as_str().unwrap().to_string();
    let v = e.rpc("mobile.people.stats", json!({ "ids": [anna], "addresses": ["Bo@B.io"] })).unwrap();
    assert_eq!(v["bo@b.io"]["received"], 2, "{v}");
    assert_eq!(v[&anna]["received"], 1, "{v}");
    assert_eq!(v[&anna]["sentTo"], 1, "{v}");
}

#[test]
fn messages_list_the_mail_exchanged_newest_first() {
    let (_t, e) = seeded();
    let v = e.rpc("mobile.people.messages", json!({ "address": " Anna@X.io ", "limit": 50 })).unwrap();
    let rows: Vec<_> = v["items"].as_array().unwrap().iter().map(|r| (r["uid"].clone(), r["direction"].clone(), r["subject"].clone(), r["mailboxPath"].clone())).collect();
    assert_eq!(
        rows,
        [(json!(4), json!("sent"), json!("Re: Hello"), json!("Sent")), (json!(1), json!("received"), json!("Hello"), json!("INBOX"))],
        "{v}"
    );
    assert!(v["next"].is_null(), "{v}");
    let anna = e.rpc("mobile.people.create", json!({ "displayName": "Anna", "emails": ["anna@x.io"] })).unwrap()["id"].clone();
    let got = e.rpc("mobile.people.messages", json!({ "id": anna, "limit": 1, "direction": "received" })).unwrap();
    assert_eq!(got["items"][0]["uid"], 1, "{got}");
    assert!(e.rpc("mobile.people.messages", json!({})).is_err());
}

#[test]
fn owners_map_addresses_to_saved_contacts() {
    let (_t, e) = seeded();
    let anna = e.rpc("mobile.people.create", json!({ "displayName": "Anna", "emails": ["anna@x.io"] })).unwrap()["id"].clone();
    let v = e.rpc("mobile.people.owners", json!({ "addresses": ["Anna@X.io", "bo@b.io"] })).unwrap();
    assert_eq!(v, json!({ "anna@x.io": { "personId": anna, "favorite": false } }));
}

#[test]
fn review_lists_unsaved_people_then_accept_and_dismiss_clear_them() {
    let (_t, e) = seeded();
    let v = e.rpc("mobile.people.review.list", json!({ "limit": 100 })).unwrap();
    // Bo is a mailing list (bulk), the user's own addresses never show
    assert_eq!(addrs(&v), ["anna@x.io", "jo@d.io"], "{v}");
    let ok = e.rpc("mobile.people.review.accept", json!({ "items": [{ "address": "anna@x.io", "name": "Anna Smith" }] })).unwrap();
    assert_eq!(ok["ids"].as_array().map(Vec::len), Some(1), "{ok}");
    assert_eq!(e.rpc("mobile.people.review.dismiss", json!({ "addresses": ["jo@d.io"] })).unwrap(), json!({ "ok": true }));
    assert_eq!(e.rpc("mobile.people.review.list", json!({ "limit": 100 })).unwrap(), json!([]));
    assert_eq!(e.rpc("mobile.people.list", json!({})).unwrap()["people"][0]["displayName"], "Anna Smith");
}

#[test]
fn duplicates_are_proposed_previewed_merged_journaled_undone_and_split() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let a = e.rpc("mobile.people.create", json!({ "displayName": "Ada Lovelace", "emails": ["ada@a.io"] })).unwrap()["id"].as_str().unwrap().to_string();
    let b = e.rpc("mobile.people.create", json!({ "displayName": "ada  lovelace", "emails": ["ada@b.io"] })).unwrap()["id"].as_str().unwrap().to_string();
    let proposals = e.rpc("mobile.people.proposals", json!({})).unwrap();
    assert_eq!(proposals.as_array().map(Vec::len), Some(1), "{proposals}");
    let preview = e.rpc("mobile.people.mergePreview", json!({ "ids": [a, b], "keepId": a })).unwrap();
    assert_eq!(preview["emails"].as_array().map(Vec::len), Some(2), "{preview}");
    assert_eq!(e.rpc("mobile.people.list", json!({})).unwrap()["total"], 2, "the preview writes nothing");
    let merged = e.rpc("mobile.people.merge", json!({ "ids": [a, b], "keepId": a })).unwrap();
    assert_eq!(merged["id"], json!(a), "{merged}");
    assert_eq!(merged["emails"].as_array().map(Vec::len), Some(2), "{merged}");
    let journal = e.rpc("mobile.people.journal", json!({ "limit": 30 })).unwrap();
    assert_eq!(journal[0]["op"], "merge", "{journal}");
    let undone = e.rpc("mobile.people.undo", json!({})).unwrap();
    assert_eq!(undone["op"], "merge", "{undone}");
    assert_eq!(e.rpc("mobile.people.list", json!({})).unwrap()["total"], 2);
    let merged = e.rpc("mobile.people.merge", json!({ "ids": [a, b], "keepId": a })).unwrap();
    let other = merged["emails"].as_array().unwrap().iter().find(|m| m["address"] == "ada@b.io").unwrap()["recordId"].clone();
    let split = e.rpc("mobile.people.split", json!({ "id": a, "recordIds": [other] })).unwrap();
    assert!(split["newId"].is_string(), "{split}");
    assert_eq!(e.rpc("mobile.people.list", json!({})).unwrap()["total"], 2);
}

/// Contacts > Export (daemon `people.export_vcf`): every card in one vCard file, written where the
/// share sheet takes a file from (the attachment cache, `<cache>/att/`).
#[test]
fn export_vcf_writes_every_card_into_the_attachment_cache() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let text = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada\r\nEMAIL:ada@a.io\r\nEND:VCARD\r\nBEGIN:VCARD\r\nVERSION:3.0\r\nFN:Bo\r\nEMAIL:bo@b.io\r\nEND:VCARD\r\n";
    e.rpc("mobile.people.importVcf", json!({ "text": text })).unwrap();
    let r = e.rpc("mobile.people.exportVcf", json!({})).unwrap();
    assert_eq!((r["name"].as_str(), r["mime"].as_str(), r["count"].as_u64()), (Some("contacts.vcf"), Some("text/vcard"), Some(2)), "{r}");
    let path = std::path::PathBuf::from(r["path"].as_str().unwrap());
    assert!(path.starts_with(tmp.path().join("cache")), "{path:?}");
    let written = std::fs::read_to_string(&path).unwrap();
    assert!(written.contains("FN:Ada") && written.contains("bo@b.io"), "{written}");
    assert!(e.rpc("mobile.people.exportVcf", json!({ "destDir": "/tmp" })).is_err());
}

#[test]
fn import_vcf_adds_the_cards_in_one_undo() {
    let tmp = tempfile::tempdir().unwrap();
    let e = open(tmp.path());
    let text = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada\r\nEMAIL:ada@a.io\r\nEND:VCARD\r\nBEGIN:VCARD\r\nVERSION:3.0\r\nFN:Bo\r\nEMAIL:bo@b.io\r\nEND:VCARD\r\n";
    let r = e.rpc("mobile.people.importVcf", json!({ "text": text })).unwrap();
    assert_eq!(r, json!({ "created": 2, "linked": 0, "skipped": 0 }));
    assert_eq!(e.rpc("mobile.people.list", json!({})).unwrap()["total"], 2);
    assert_eq!(e.rpc("mobile.people.undo", json!({})).unwrap()["op"], "import");
    assert_eq!(e.rpc("mobile.people.list", json!({})).unwrap()["total"], 0);
    assert_eq!(e.rpc("mobile.people.undo", json!({})).unwrap(), serde_json::Value::Null);
}

/// 2026-12-30: the sort picker of Contacts did nothing on the phone.
#[test]
fn contacts_sort_by_mail_and_by_last_contact() {
    let (_tmp, e) = seeded();
    for (name, email) in [("Anna", "anna@x.io"), ("Bo", "bo@b.io"), ("Abe", "abe@z.io")] {
        e.rpc("mobile.people.create", json!({ "displayName": name, "emails": [email] })).unwrap();
    }
    let names = |sort: serde_json::Value| {
        let v = e.rpc("mobile.people.list", json!({ "sort": sort })).unwrap();
        v["people"].as_array().unwrap().iter().map(|p| p["displayName"].as_str().unwrap().to_string()).collect::<Vec<_>>()
    };
    assert_eq!(names(json!("name")), ["Abe", "Anna", "Bo"]);
    assert_eq!(names(json!(null)), ["Abe", "Anna", "Bo"]);
    assert_eq!(names(json!("total")).last().unwrap(), "Abe", "no mail with Abe");
    assert_eq!(names(json!("last")).last().unwrap(), "Abe", "never heard of");
}
