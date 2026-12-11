//! `mobile.views.keywords` and `mobile.views.keywordDetail`: the view builder's terms for an open
//! message, ranked against the phone's index, and who sends a term about what.

use mailvault_mobile_engine::{Engine, MemorySecrets};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn open(dir: &Path) -> Engine {
    Engine::open(dir, &dir.join("cache"), Arc::new(MemorySecrets::default())).unwrap()
}

fn idle(e: &Engine) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while !e.search_idle() {
        assert!(Instant::now() < deadline, "the index never went idle");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Twenty messages that all say "update"; three of them about "Kubernetes" from two senders.
fn seeded() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    drop(open(tmp.path()));
    for s in ["search.db", "search.db-wal", "search.db-shm"] {
        let _ = std::fs::remove_file(tmp.path().join(s));
    }
    let mut c = Connection::open(tmp.path().join("mobile.db")).unwrap();
    let tx = c.transaction().unwrap();
    tx.execute(
        "INSERT INTO accounts (id, email, display_name, imap_host, imap_port, security, created_ms)
         VALUES ('a1', 'a1@example.test', 'U', 'imap.example.test', 993, 'ssl', 1)",
        [],
    )
    .unwrap();
    tx.execute("INSERT INTO folders (account_id, path, name) VALUES ('a1', 'INBOX', 'INBOX')", []).unwrap();
    for uid in 1..=20i64 {
        let (subject, name, addr) = match uid {
            1 => ("Kubernetes cluster update", "Ada", "ada@example.test"),
            2 => ("Re: Kubernetes cluster update", "Ada", "ada@example.test"),
            3 => ("Kubernetes upgrade window", "Bob", "bob@example.test"),
            _ => ("Weekly update", "News", "news@example.test"),
        };
        tx.execute(
            "INSERT INTO messages
             (account_id, folder, uid, subject, from_name, from_address, date_ms, snippet, seen, flagged, has_attachments, message_id)
             VALUES ('a1', 'INBOX', ?1, ?2, ?3, ?4, ?5, '', 0, 0, 0, ?6)",
            (uid, subject, name, addr, 1_700_000_000_000 + uid * 60_000, format!("<kw-{uid}@example.test>")),
        )
        .unwrap();
    }
    tx.execute(
        "INSERT INTO bodies (account_id, folder, uid, html, text) VALUES ('a1', 'INBOX', 1, NULL, 'Please drain the kubernetes nodes before the update.')",
        [],
    )
    .unwrap();
    tx.commit().unwrap();
    tmp
}

fn terms(v: &Value, kind: &str) -> Vec<String> {
    v["keywords"].as_array().unwrap().iter().filter(|k| k["kind"] == kind).map(|k| k["term"].as_str().unwrap().to_string()).collect()
}

#[test]
fn rare_terms_rank_above_common_ones() {
    let tmp = seeded();
    let e = open(tmp.path());
    idle(&e);
    let k = e.rpc("mobile.views.keywords", json!({ "accountId": "a1", "folder": "INBOX", "uid": 1 })).unwrap();
    assert_eq!(k["available"], true, "{k}");
    let words = terms(&k, "word");
    let kube = words.iter().position(|w| w == "kubernetes").expect("kubernetes is a keyword");
    if let Some(update) = words.iter().position(|w| w == "update") {
        assert!(kube < update, "rare first: {words:?}");
    }
    assert!(e.rpc("mobile.views.keywords", json!({ "accountId": "a1", "folder": "INBOX", "uid": 99 })).is_err());
}

#[test]
fn detail_names_who_sends_a_term_and_about_what() {
    let tmp = seeded();
    let e = open(tmp.path());
    idle(&e);
    let d = e.rpc("mobile.views.keywordDetail", json!({ "term": "kubernetes" })).unwrap();
    assert_eq!(d["available"], true, "{d}");
    assert_eq!(d["total"], 3);
    assert_eq!(d["senders"][0], json!({ "name": "Ada", "address": "ada@example.test", "count": 2 }));
    assert_eq!(d["senders"][1]["address"], "bob@example.test");
    // A reply folds into its thread's subject.
    assert_eq!(d["subjects"][0], json!({ "subject": "Kubernetes cluster update", "sender": "Ada", "count": 2 }));
    assert!(e.rpc("mobile.views.keywordDetail", json!({ "term": "  " })).is_err());
}
