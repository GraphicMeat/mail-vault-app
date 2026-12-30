//! How a saved view (`app_db::views`) becomes search-index requests: the part both apps share.
//! The daemon (`handlers/views.rs`) and the phone engine (`views.rs`) run these requests on their
//! own index and turn the hits into the rows their lists show; the definition, the tag and field
//! identities from `app.db`, and the per-account request are worked out here, the same way for
//! both.
//!
//! Every `app.db` read is [`definition`] and [`filter_keys`]: a caller does both before it takes
//! its index lock, and never holds the two at once.

use crate::app_db::{self, views::{self, ViewDef}};
use crate::search_index::query::SearchRequest;
use rusqlite::Connection;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};

/// One account a view runs over, as the app knows it.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewAccount {
    pub account_id: String,
    /// The account's own address, for "addressed to me" / "not from me".
    #[serde(default)]
    pub address: String,
    /// Its other own addresses (default From, aliases), which count for
    /// "addressed to me" / "not from me" as the login does.
    #[serde(default)]
    pub aliases: Vec<String>,
    /// Server paths, so a row can name the mailbox it came from rather than
    /// the vault directory it is stored in.
    #[serde(default)]
    pub known_mailboxes: Vec<String>,
    /// IMAP special-use attribute to server path, for this account. A folder
    /// name is a per-mailbox word, so "not the bin" is only answerable here.
    #[serde(default)]
    pub special_use: HashMap<String, String>,
    /// Server path to uids: messages deleted in the app whose vault copy the
    /// index still holds. The mail list hides them, so no view counts them.
    #[serde(default)]
    pub gone: HashMap<String, Vec<u32>>,
}

impl ViewAccount {
    /// Adds the folders and special-use roles of the account's cached folder
    /// list (`custody::cache::load_mailboxes`) that the app did not send. The
    /// app only knows the folders of accounts it has shown lately, and a
    /// folder missing here reads as local-only: its mail is never counted or
    /// hidden. What the app sent stays, first.
    pub fn fill_from_listing(&mut self, listing: &str) {
        let Ok(listing) = serde_json::from_str::<Value>(listing) else { return };
        let list = if listing.is_array() {
            Some(&listing)
        } else {
            listing
                .get("mailboxes")
                .filter(|a| a.as_array().is_some_and(|a| !a.is_empty()))
                .or_else(|| listing.get("lastKnownGoodMailboxes"))
        };
        fn walk(list: &Value, account: &mut ViewAccount) {
            for m in list.as_array().into_iter().flatten() {
                if let Some(path) = m["path"].as_str().filter(|p| !p.is_empty()) {
                    if !account.known_mailboxes.iter().any(|known| known == path) {
                        account.known_mailboxes.push(path.to_owned());
                    }
                    if let Some(role) = m["specialUse"].as_str().filter(|r| !r.is_empty()) {
                        account.special_use.entry(role.to_owned()).or_insert_with(|| path.to_owned());
                    }
                }
                walk(&m["children"], account);
            }
        }
        if let Some(list) = list {
            walk(list, self);
        }
    }
}

/// The definition to run: a saved view by id (`viewId`), or one handed over inline (`def`; which
/// is how "save this search as a view" previews before it is saved).
///
/// `onlyUnread` narrows it to unread mail, for the list's Unread filter: the same query the view's
/// unread badge counts, so the two cannot disagree. A view of read mail then holds nothing.
pub fn definition(conn: &Connection, params: &Value) -> Result<ViewDef, String> {
    let mut def = stored_definition(conn, params)?;
    if params.get("onlyUnread").and_then(Value::as_bool) == Some(true) {
        if def.unread == Some(false) {
            // No mailbox has this name.
            def.mailboxes = vec![String::new()];
        }
        def.unread = Some(true);
    }
    Ok(def)
}

fn stored_definition(conn: &Connection, params: &Value) -> Result<ViewDef, String> {
    if let Some(id) = params.get("viewId").and_then(Value::as_str) {
        return views::get(conn, id)?.map(|view| view.def).ok_or_else(|| format!("no such view: {id}"));
    }
    serde_json::from_value(params.get("def").cloned().unwrap_or(Value::Null)).map_err(|e| format!("def: {e}"))
}

/// Per account, the identities (`app_db::identity::msg_key`) that satisfy every tag and every
/// field condition the view names. Absent when the view narrows on neither — which is not the
/// same as an empty list, and the difference is "show everything" against "show nothing".
pub fn filter_keys(conn: &Connection, def: &ViewDef, accounts: &[ViewAccount]) -> Result<HashMap<String, Vec<String>>, String> {
    let mut keys = HashMap::new();
    if !narrows_by_metadata(def) {
        return Ok(keys);
    }
    for account in accounts {
        let mut allowed: Option<BTreeSet<String>> = None;
        if !def.tags.is_empty() {
            let carried = app_db::tags::messages_with_every_tag(conn, &account.account_id, &def.tags)?;
            allowed = Some(carried.into_iter().collect());
        }
        for filter in &def.fields {
            let matched: BTreeSet<String> = app_db::fields::messages_matching(conn, &account.account_id, filter)?.into_iter().collect();
            allowed = Some(match allowed {
                Some(existing) => existing.intersection(&matched).cloned().collect(),
                None => matched,
            });
        }
        keys.insert(account.account_id.clone(), allowed.unwrap_or_default().into_iter().collect());
    }
    Ok(keys)
}

/// Whether the view narrows on anything `app.db` holds rather than the index.
pub fn narrows_by_metadata(def: &ViewDef) -> bool {
    !def.tags.is_empty() || !def.fields.is_empty()
}

/// The login and every alias, lowercased, deduped, blanks dropped.
pub fn own_addresses(account: &ViewAccount) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in std::iter::once(&account.address).chain(account.aliases.iter()) {
        let address = raw.trim().to_lowercase();
        if !address.is_empty() && !out.contains(&address) {
            out.push(address);
        }
    }
    out
}

/// The folders a view reads downloaded mail from only: server-only mail there
/// is mail just deleted or spam, and would come back in the view it left.
const TRASH_AND_SPAM: [&str; 2] = ["\\Trash", "\\Junk"];

/// The index request for one account of a view at `now` (unix seconds). `keys`: [`filter_keys`].
pub fn request_for(def: &ViewDef, account: &ViewAccount, keys: &HashMap<String, Vec<String>>, now: i64) -> SearchRequest {
    let own = own_addresses(account);
    let (date_from, date_to) = views::date_window(def, now);
    SearchRequest {
        account_id: account.account_id.clone(),
        account_ids: Vec::new(),
        query: def.query.clone(),
        mailboxes: (!def.mailboxes.is_empty()).then(|| def.mailboxes.clone()),
        mailboxes_excluded: def
            .mailboxes_excluded
            .iter()
            .cloned()
            .chain(def.exclude_special.iter().filter_map(|use_| account.special_use.get(use_).cloned()))
            .collect(),
        header_only_excluded: TRASH_AND_SPAM
            .iter()
            .filter_map(|role| Some((account.account_id.clone(), account.special_use.get(*role)?.clone())))
            .collect(),
        sender: def.sender.clone(),
        subject: def.subject.clone(),
        gone: Vec::new(),
        waiting: Vec::new(),
        // "The last N days" and "last month" are resolved now, not when the
        // view was saved.
        date_from,
        date_to,
        has_attachments: def.has_attachments,
        unread: def.unread,
        starred: def.starred,
        answered: def.answered,
        to_any: if def.to_me { own.clone() } else { Vec::new() },
        recipient: def.to.clone(),
        recipient_not: def.exclude_to.clone(),
        from_none: if def.not_from_me { own } else { Vec::new() },
        from_any: def.senders.clone(),
        from_not: def.exclude_senders.clone(),
        to_not: def.exclude_recipients.clone(),
        exclude_keys: def.exclude_messages.clone(),
        exclude_terms: def.exclude_terms.clone(),
        // A tag or field filter with no identities behind it matches nothing,
        // which is the correct answer for a tag nobody has used.
        msg_keys: narrows_by_metadata(def).then(|| keys.get(&account.account_id).cloned().unwrap_or_default()),
        // The list shows one row per message, however many folders hold it.
        uid: None,
        one_per_message: true,
        limit: None,
        offset: 0,
        after: None,
    }
}

/// The accounts of `accounts` a view runs over: those its definition names, or every one when it
/// names none (a view made before a second account was added must not empty itself when one
/// arrives).
pub fn in_scope<'a, 'd>(def: &'d ViewDef, accounts: &'a [ViewAccount]) -> impl Iterator<Item = &'a ViewAccount> + use<'a, 'd> {
    accounts.iter().filter(move |account| def.accounts.is_empty() || def.accounts.contains(&account.account_id))
}

/// The view's requests, one per group of accounts it filters alike, each with `account_ids` set to
/// its group (and `account_id` empty). Every FTS probe runs over the whole index whatever account
/// it is for, so one statement per account paid for the same match once per account: ~0.18s each
/// on a 19-account vault, held on the index lock a click waits on. An account whose filters differ
/// (its own address, its own bin, its own tags) gets its own.
pub fn batches<'a>(def: &ViewDef, accounts: &'a [ViewAccount], keys: &HashMap<String, Vec<String>>, now: i64) -> Vec<(SearchRequest, Vec<&'a ViewAccount>)> {
    let mut batches: Vec<(SearchRequest, Vec<&ViewAccount>)> = Vec::new();
    let mut excluded: Vec<(&str, Vec<(String, String)>)> = Vec::new();
    for account in in_scope(def, accounts) {
        let mut request = request_for(def, account, keys, now);
        request.account_id.clear();
        // Named per account, so it never splits a group: a Trash called
        // "Bin" elsewhere is no reason for another whole-index probe.
        let header_only = std::mem::take(&mut request.header_only_excluded);
        match batches.iter().position(|(alike, _)| *alike == request) {
            Some(at) => batches[at].1.push(account),
            None => batches.push((request, vec![account])),
        }
        excluded.push((account.account_id.as_str(), header_only));
    }
    for (request, group) in &mut batches {
        for (id, folders) in &mut excluded {
            if group.iter().any(|account| account.account_id == *id) {
                request.header_only_excluded.append(folders);
            }
        }
        request.gone = group
            .iter()
            .flat_map(|account| account.gone.iter().map(|(path, uids)| (account.account_id.clone(), path.clone(), uids.clone())))
            .collect();
        request.account_ids = group.iter().map(|account| account.account_id.clone()).collect();
    }
    batches
}

/// The request that finds the message `uid` of `account`'s `mailbox` only when the view holds it;
/// `None` when the view never looks there.
pub fn holding(def: &ViewDef, account: &ViewAccount, keys: &HashMap<String, Vec<String>>, now: i64, mailbox: &str, uid: u32) -> Option<SearchRequest> {
    if !def.mailboxes.is_empty() && !def.mailboxes.iter().any(|m| m == mailbox) {
        return None;
    }
    let (request, _) = batches(def, std::slice::from_ref(account), keys, now).pop()?;
    Some(SearchRequest { mailboxes: Some(vec![mailbox.to_string()]), uid: Some(uid), ..request })
}

/// Which of `views` (each with its [`filter_keys`]) hold each of `headers`, rows of `account`'s
/// `mailbox` as the header cache keeps them: uid to view ids. Answered from an index of these rows
/// alone, for mail that arrived a moment ago and that the real index has not read yet. The rows
/// carry no body, so words match in the preview line at most.
pub fn views_of_headers(
    account: &ViewAccount,
    mailbox: &str,
    headers: &[Value],
    views: &[(String, ViewDef, HashMap<String, Vec<String>>)],
    now: i64,
) -> Result<HashMap<u32, Vec<String>>, String> {
    use crate::search_index::{db, query, reconcile::listed_row, writer};
    let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
    db::ensure_schema(&conn).map_err(|e| e.to_string())?;
    let mut uids = Vec::new();
    for header in headers {
        let Some(uid) = header.get("uid").and_then(Value::as_u64).and_then(|uid| u32::try_from(uid).ok()) else { continue };
        let (mut doc, _, letters) = listed_row(uid, header);
        doc.body_text = header.get("snippet").and_then(Value::as_str).unwrap_or("").to_string();
        let flags: Vec<String> = letters.chars().map(String::from).collect();
        writer::index_doc(&conn, &account.account_id, mailbox, uid, &doc, &flags)?;
        uids.push(uid);
    }
    let mut out: HashMap<u32, Vec<String>> = HashMap::new();
    for (id, def, keys) in views {
        for uid in &uids {
            let Some(request) = holding(def, account, keys, now, mailbox, *uid) else { continue };
            if !query::member_keys(&conn, &request)?.is_empty() {
                out.entry(*uid).or_default().push(id.clone());
            }
        }
    }
    Ok(out)
}

/// The request for the message itself, whatever the views say: is it indexed, and what is it.
pub fn one_message(account_id: &str, mailbox: &str, uid: u32) -> SearchRequest {
    SearchRequest { account_id: account_id.into(), mailboxes: Some(vec![mailbox.into()]), uid: Some(uid), limit: Some(1), ..SearchRequest::default() }
}

/// The views picked to hide: `default` everywhere (None is every view), an
/// account's own pick in place of it in that account, and a folder's own pick
/// in place of both in that folder. `[]` hides nothing where it applies.
pub struct HidePicks {
    pub default: Option<Vec<String>>,
    pub by_account: HashMap<String, Vec<String>>,
    pub by_mailbox: HashMap<String, HashMap<String, Vec<String>>>,
}

impl HidePicks {
    pub fn names_anywhere(&self, view: &str) -> bool {
        let named = |ids: &Vec<String>| ids.iter().any(|id| id == view);
        self.default.as_ref().is_none_or(named)
            || self.by_account.values().any(named)
            || self.by_mailbox.values().flat_map(HashMap::values).any(named)
    }

    /// The pick that holds in this account's folders that have none of their own.
    fn in_account(&self, view: &str, account: &str) -> bool {
        match self.by_account.get(account) {
            Some(ids) => ids.iter().any(|id| id == view),
            None => self.default.as_ref().is_none_or(|ids| ids.iter().any(|id| id == view)),
        }
    }

    /// Whether `view` can hide anything in `account` at all.
    pub fn runs_for(&self, view: &str, account: &str) -> bool {
        self.in_account(view, account)
            || self
                .by_mailbox
                .get(account)
                .is_some_and(|boxes| boxes.values().any(|ids| ids.iter().any(|id| id == view)))
    }

    pub fn in_mailbox(&self, view: &str, account: &str, mailbox: &str) -> bool {
        match self.by_mailbox.get(account).and_then(|boxes| boxes.get(mailbox)) {
            Some(ids) => ids.iter().any(|id| id == view),
            None => self.in_account(view, account),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn account(id: &str, address: &str) -> ViewAccount {
        ViewAccount { account_id: id.into(), address: address.into(), ..ViewAccount::default() }
    }

    #[test]
    fn own_addresses_are_the_login_and_aliases_once_each() {
        let a = ViewAccount { aliases: vec![" Me@X.test ".into(), "alt@x.test".into(), "".into()], ..account("a", "me@x.test") };
        assert_eq!(own_addresses(&a), vec!["me@x.test".to_string(), "alt@x.test".to_string()]);
    }

    #[test]
    fn saved_search_keeps_subject_recipient_and_exclusions_after_round_trip() {
        let def: ViewDef = serde_json::from_value(json!({
            "query": "invoice",
            "subject": "march",
            "to": "finance@x.test",
            "excludeTo": "@y.test",
            "excludeTerms": ["paid", "old project"],
            "toMe": true
        })).unwrap();
        let stored: ViewDef = serde_json::from_str(&serde_json::to_string(&def).unwrap()).unwrap();
        let r = request_for(&stored, &account("a", "me@x.test"), &HashMap::new(), 0);
        assert_eq!(r.subject.as_deref(), Some("march"));
        assert_eq!(r.recipient.as_deref(), Some("finance@x.test"));
        assert_eq!(r.recipient_not.as_deref(), Some("@y.test"));
        assert_eq!(r.to_any, vec!["me@x.test"]);
        assert_eq!(r.exclude_terms, vec!["paid", "old project"]);
    }

    #[test]
    fn a_view_with_no_metadata_filter_sends_no_identities() {
        let def = ViewDef { query: "invoice".into(), ..ViewDef::default() };
        let r = request_for(&def, &account("a", "me@x.test"), &HashMap::new(), 0);
        assert_eq!(r.msg_keys, None);
        let tagged = ViewDef { tags: vec!["t".into()], ..ViewDef::default() };
        assert_eq!(request_for(&tagged, &account("a", "me@x.test"), &HashMap::new(), 0).msg_keys, Some(Vec::new()), "a tag nobody used finds nothing");
    }

    #[test]
    fn needs_reply_resolves_the_bin_per_account_and_the_own_addresses() {
        let mut a = account("a", "me@x.test");
        a.special_use.insert("\\Trash".into(), "Papierkorb".into());
        let def = ViewDef { exclude_special: vec!["\\Trash".into(), "\\Junk".into()], to_me: true, not_from_me: true, ..ViewDef::default() };
        let r = request_for(&def, &a, &HashMap::new(), 0);
        assert_eq!(r.mailboxes_excluded, vec!["Papierkorb".to_string()]);
        assert_eq!(r.to_any, vec!["me@x.test".to_string()]);
        assert_eq!(r.from_none, vec!["me@x.test".to_string()]);
    }

    #[test]
    fn accounts_filtered_alike_share_one_request_and_a_named_scope_is_kept() {
        let accounts = vec![account("a", ""), account("b", ""), account("c", "c@x.test")];
        let def = ViewDef { starred: Some(true), ..ViewDef::default() };
        let got = batches(&def, &accounts, &HashMap::new(), 0);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0.account_ids, vec!["a", "b", "c"]);
        let mine = ViewDef { to_me: true, accounts: vec!["a".into(), "c".into()], ..ViewDef::default() };
        let got = batches(&mine, &accounts, &HashMap::new(), 0);
        assert_eq!(got.iter().map(|(r, _)| r.account_ids.clone()).collect::<Vec<_>>(), vec![vec!["a".to_string()], vec!["c".to_string()]]);
        assert_eq!(in_scope(&mine, &accounts).count(), 2);
    }

    #[test]
    fn views_of_headers_finds_mail_no_index_holds() {
        let headers = [
            json!({"uid": 7, "subject": "Invoice", "from": {"address": "pay@bills.test"}, "to": [{"address": "me@x.test"}], "flags": [], "messageId": "<7@x>"}),
            json!({"uid": 8, "subject": "Hello", "from": {"address": "ann@x.test"}, "flags": ["\\Seen"], "snippet": "about the invoice"}),
        ];
        let view = |id: &str, def: Value| (id.to_string(), serde_json::from_value::<ViewDef>(def).unwrap(), HashMap::new());
        let views = [
            view("bills", json!({"senders": ["bills.test"]})),
            view("unread", json!({"unread": true})),
            view("words", json!({"query": "invoice"})),
            view("work", json!({"mailboxes": ["Work"]})),
            view("other", json!({"accounts": ["b"]})),
        ];
        let got = views_of_headers(&account("a", "me@x.test"), "INBOX", &headers, &views, 1_800_000_000).unwrap();
        assert_eq!(got[&7], vec!["bills", "unread", "words"]);
        assert_eq!(got[&8], vec!["words"]);
    }

    #[test]
    fn a_trash_of_another_name_is_left_out_without_another_request() {
        let trash = |id: &str, path: &str| {
            let mut a = account(id, "");
            a.special_use.insert("\\Trash".into(), path.into());
            a
        };
        let accounts = vec![trash("a", "[Gmail]/Bin"), trash("b", "Trash"), account("c", "")];
        let got = batches(&ViewDef::default(), &accounts, &HashMap::new(), 0);
        assert_eq!(got.len(), 1, "one whole-index probe for all of them");
        assert_eq!(got[0].0.header_only_excluded, vec![("a".to_string(), "[Gmail]/Bin".to_string()), ("b".to_string(), "Trash".to_string())]);
    }

    /// The app knows an account's folders only once it has shown them; the
    /// daemon's cached folder list fills in the rest, and never drops what the
    /// app sent.
    #[test]
    fn the_cached_folder_list_fills_in_folders_and_roles_the_app_did_not_send() {
        let listing = json!({
            "mailboxes": [],
            "lastKnownGoodMailboxes": [
                { "path": "INBOX", "specialUse": "\\Inbox" },
                { "path": "[Gmail]", "noselect": true, "children": [
                    { "path": "[Gmail]/Bin", "specialUse": "\\Trash" },
                ] },
            ],
        })
        .to_string();
        let mut empty = account("a", "");
        empty.fill_from_listing(&listing);
        assert_eq!(empty.known_mailboxes, vec!["INBOX", "[Gmail]", "[Gmail]/Bin"]);
        assert_eq!(empty.special_use.get("\\Trash").map(String::as_str), Some("[Gmail]/Bin"));

        let mut sent = ViewAccount { known_mailboxes: vec!["New".into(), "INBOX".into()], ..account("a", "") };
        sent.special_use.insert("\\Trash".into(), "Papierkorb".into());
        sent.fill_from_listing(&listing);
        assert_eq!(sent.known_mailboxes, vec!["New", "INBOX", "[Gmail]", "[Gmail]/Bin"]);
        assert_eq!(sent.special_use.get("\\Trash").map(String::as_str), Some("Papierkorb"), "the app's own word wins");

        let mut broken = account("a", "");
        broken.fill_from_listing("not json");
        assert!(broken.known_mailboxes.is_empty());
    }

    #[test]
    fn a_definition_is_a_saved_view_or_one_handed_over() {
        let dir = std::env::temp_dir().join(format!("mv-view-eval-{}", uuid::Uuid::new_v4()));
        let c = app_db::db::open(&dir).unwrap();
        views::ensure_starters(&c).unwrap();
        assert_eq!(definition(&c, &json!({ "viewId": "builtin-starred" })).unwrap().starred, Some(true));
        assert!(definition(&c, &json!({ "viewId": "nope" })).is_err());
        assert!(definition(&c, &json!({ "def": { "hasAttachments": true } })).unwrap().has_attachments);
    }
}
