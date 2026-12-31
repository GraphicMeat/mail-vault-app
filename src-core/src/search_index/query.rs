//! Search queries over the index. Spec §6.4.
//!
//! User text reaches SQLite only as bound parameters. FTS strings are always
//! double-quoted with `"` doubled, so no FTS syntax (`OR`, `NEAR`, `*`, `:`)
//! passes through.

use crate::search_index::text::{cjk_units, is_cjk, vault_dir_name};
use rusqlite::types::Value;

pub const DEFAULT_LIMIT: usize = 500;
pub const MAX_LIMIT: usize = 2000;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MatchPlan {
    /// FTS string for the whole query, when ≥3 chars.
    pub whole: Option<String>,
    /// FTS strings for `msg_cjk`, one per CJK-short term.
    pub cjk: Vec<String>,
    /// Lowercase query when every term is Latin-short.
    pub like: Option<String>,
    /// Lowercase strings for snippet / matched_in.
    pub needles: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchRequest {
    pub account_id: String,
    /// Several accounts in one statement, in place of `account_id` when not
    /// empty. Every FTS probe is uncorrelated and runs over the whole index,
    /// so one statement per account paid for the same match once per account.
    /// Daemon-side only: never read off an RPC's params.
    #[serde(skip)]
    pub account_ids: Vec<String>,
    pub query: String,
    /// Server paths; sanitized here.
    pub mailboxes: Option<Vec<String>>,
    /// Server paths to leave out, whatever else matched — how a view says
    /// "not Trash, not Spam". Applied after `mailboxes`.
    pub mailboxes_excluded: Vec<String>,
    /// `(account, server path)`: folders whose mail counts only when it was
    /// downloaded. A header-only row there (`reconcile::add_listed_rows`) is
    /// left out. How a view keeps mail just deleted from coming back out of
    /// Trash. Daemon-side only: never read off an RPC's params.
    #[serde(skip)]
    pub header_only_excluded: Vec<(String, String)>,
    /// `(account, server path, uids)`: messages to leave out, deleted in the
    /// app before the index let go of them. Daemon-side only.
    #[serde(skip)]
    pub gone: Vec<(String, String, Vec<u32>)>,
    /// The same, for messages on their way out that may still come back (a
    /// delete whose Undo is offered). Left out after `one_per_message` picked a
    /// message's copy, so no copy in another folder steps in for one.
    #[serde(skip)]
    pub waiting: Vec<(String, String, Vec<u32>)>,
    pub sender: Option<String>,
    /// The search box's `subject:`: words the subject line holds, in any case.
    /// Never the body or the sender.
    pub subject: Option<String>,
    /// Unix seconds, inclusive.
    pub date_from: Option<i64>,
    /// Unix seconds, inclusive.
    pub date_to: Option<i64>,
    pub has_attachments: bool,
    /// Saved-view filters. `None` leaves the flag alone; `Some(true)` demands
    /// it. Flags are the Maildir letters the file name carries (`S` seen,
    /// `F` flagged, `R` replied), which is the only place they live.
    pub unread: Option<bool>,
    pub starred: Option<bool>,
    pub answered: Option<bool>,
    /// Keep a message only if one of these appears among its addresses. Used
    /// by "Needs reply" for the account's own address; matched against
    /// `addrs_lc`, which merges To, Cc, Bcc and Reply-To, so a message that
    /// only Cc'd you counts.
    pub to_any: Vec<String>,
    /// An explicit `to:` in a saved search also has to match when the
    /// person editing the view turns on "To me" (the `to_any` group).
    #[serde(skip)]
    pub recipient: Option<String>,
    /// Drop what `recipient` with this text would keep: "recipient is not".
    #[serde(skip)]
    pub recipient_not: Option<String>,
    /// Drop a message sent by any of these. "Needs reply" excludes your own
    /// sent mail this way.
    pub from_none: Vec<String>,
    /// Keep a message only if its sender is one of these: a whole address
    /// (`billing@acme.test`) or a domain (`acme.test`, taking its subdomains).
    /// Exact, never a substring: `n@x.test` is not `ann@x.test`.
    pub from_any: Vec<String>,
    /// Drop a message from any of these senders, matched like `from_any`.
    pub from_not: Vec<String>,
    /// Drop a message sent to any of these whole addresses (To, Cc, Bcc).
    /// Exact, never a substring.
    pub to_not: Vec<String>,
    /// Drop these messages, by `msg_key`: the ones a person said do not belong.
    pub exclude_keys: Vec<String>,
    /// Drop a message that holds any of these words or phrases anywhere the
    /// query itself would look: the search box's `-term`.
    /// ponytail: a message whose body is not indexed yet can only be excluded
    /// by its headers; it goes once the body sweep reaches it.
    pub exclude_terms: Vec<String>,
    /// Restrict to these identities (`app_db::identity::msg_key`). This is how
    /// a view filtered by tag or by a custom field narrows: the identities come
    /// from `app.db`, the rows from here. `Some(empty)` matches nothing, which
    /// is what a tag nobody has used means.
    pub msg_keys: Option<Vec<String>>,
    /// A message in several folders is found once per account: a copy outside
    /// Trash and Spam (`header_only_excluded`), of those one that was
    /// downloaded, of those the Inbox's, then the newest. What `unread`
    /// asks is asked of that copy. For a caller that lists one row per message
    /// (`view_eval`). `member_keys` names every copy all the same.
    /// Daemon-side only: never read off an RPC's params.
    #[serde(skip)]
    pub one_per_message: bool,
    /// Only the message of this uid, in the one folder `mailboxes` names.
    /// Daemon-side only: never read off an RPC's params.
    #[serde(skip)]
    pub uid: Option<u32>,
    /// Default 500, max 2000. `Some(0)` counts and reads no page.
    pub limit: Option<usize>,
    /// Hits to skip, for a caller that walks past the cap one page at a time.
    pub offset: usize,
    /// Only the hits after this one, in the order a page is in. `total` counts
    /// the hits before it too. Daemon-side only: never read off an RPC's params.
    #[serde(skip)]
    pub after: Option<PageKey>,
}

/// Where a list page ended: its last hit's place in the order (`date_utc`,
/// then the row id, both newest first). Unlike a count of hits, it stays put
/// when mail before it is read, deleted or comes in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageKey {
    pub date: i64,
    pub row_id: i64,
}

impl PageKey {
    /// The `cursor` of a call. None, for the first page, when it is absent or
    /// of a shape an older version kept.
    pub fn from_param(params: &serde_json::Value) -> Option<Self> {
        params.get("cursor").and_then(|cursor| serde_json::from_value(cursor.clone()).ok())
    }
}

/// The newest `limit` of the hits several requests found (each asked for one
/// more than `limit`, with the request it came from), and where they end:
/// None when there is nothing after them.
pub fn newest_page(mut hits: Vec<(usize, SearchHit)>, limit: usize) -> (Vec<(usize, SearchHit)>, Option<PageKey>) {
    hits.sort_by(|(_, a), (_, b)| b.date_utc.cmp(&a.date_utc).then(b.row_id.cmp(&a.row_id)));
    let more = hits.len() > limit;
    hits.truncate(limit);
    let end = hits.last().filter(|_| more).map(|(_, hit)| PageKey { date: hit.date_utc, row_id: hit.row_id });
    (hits, end)
}

/// The `msg_key` of a row, in SQL: the `Message-ID` without its angle
/// brackets, else the mailbox and uid. Mirrors `app_db::identity::msg_key`.
pub const MSG_KEY_SQL: &str =
    "COALESCE(NULLIF(trim(m.message_id, '<> '), ''), 'u:' || m.vault_dir || ':' || m.uid)";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchHit {
    pub account_id: String,
    pub vault_dir: String,
    pub uid: u32,
    /// The name the row's flags read off (`message_store::flags_name` of
    /// `messages.filename` and `messages.flags`): a JMAP record's name holds none.
    pub filename: String,
    /// The Message-ID indexed for this uid, rechecked by the reader when opened.
    pub message_id: Option<String>,
    /// Stored list-row metadata. Search result assembly must not parse the `.eml`.
    pub row_json: String,
    /// Whether any matched query term appears in the indexed body column.
    pub body_matched: bool,
    /// Same, for the indexed attachment-text column. A hit the attachment
    /// alone carries is invisible in the message the reader opens, so the row
    /// has to say where the match actually lives.
    pub attach_matched: bool,
    /// The list's preview line (`messages.snippet`), when a body has been read.
    pub snippet: Option<String>,
    /// Internal merge keys preserving SQLite's existing newest-first order across mailbox batches.
    pub date_utc: i64,
    pub row_id: i64,
    /// The read state the header cache holds for this message, when the caller
    /// looked it up (`None` here: the index knows only the file name's). A
    /// result row shows it ahead of the name's.
    pub seen: Option<bool>,
}

/// One message's read state as the header cache (the server's) holds it, for
/// `install_header_seen`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeaderSeen {
    pub account_id: String,
    pub vault_dir: String,
    pub uid: u32,
    pub seen: bool,
    /// The header's normalized Message-ID (`custody::cache::message_id_key`). A
    /// uid alone can name another message after a UIDVALIDITY reissue: the state
    /// applies to a vault message only when the two Message-IDs do not differ
    /// (a side with none cannot contradict the other).
    pub message_id: Option<String>,
}

const HEADER_SEEN_TABLE: &str = "CREATE TEMP TABLE IF NOT EXISTS header_seen \
    (account_id TEXT NOT NULL, vault_dir TEXT NOT NULL, uid INTEGER NOT NULL, seen INTEGER NOT NULL, message_id TEXT, \
     PRIMARY KEY (account_id, vault_dir, uid)) WITHOUT ROWID";

/// Replaces the read states the `unread` filter takes ahead of a file name's.
/// The index's `flags` come off the vault file's name, which a flag change the
/// server reports (read on another device) never renames; the header cache is
/// kept current by sync. A temp table, like `view_keys`: per connection, so it
/// holds until the next call, and the cache's rows outnumber a statement's
/// parameters. A message it names nothing for keeps its file's flags.
pub fn install_header_seen(conn: &rusqlite::Connection, rows: &[HeaderSeen]) -> Result<(), String> {
    conn.execute_batch(&format!("{HEADER_SEEN_TABLE}; DELETE FROM temp.header_seen;")).map_err(|e| e.to_string())?;
    if rows.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    {
        let mut insert = tx
            .prepare_cached("INSERT OR REPLACE INTO temp.header_seen(account_id, vault_dir, uid, seen, message_id) VALUES (?1, ?2, ?3, ?4, ?5)")
            .map_err(|e| e.to_string())?;
        for row in rows {
            insert.execute(rusqlite::params![row.account_id, row.vault_dir, row.uid, row.seen, row.message_id]).map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Default)]
pub struct SearchPage {
    pub hits: Vec<SearchHit>,
    pub total: u64,
    pub needles: Vec<String>,
}

/// One (filename, mime) attachment of a `NoteCandidate`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NoteAttachment {
    pub filename: String,
    pub mime: String,
    /// `attachments.part_index`, for the daemon's attachment-read RPC.
    pub part_index: i64,
}

/// A message this index says came from one of Notes to Self's own
/// identities, raw enough for `notes_to_self::is_note_to_self` and
/// `classify` to judge: sender filtering only, everything else (recipient
/// set, column) is the caller's call.
#[derive(Debug, Clone, Default)]
pub struct NoteCandidate {
    pub row_id: i64,
    pub account_id: String,
    pub vault_dir: String,
    pub uid: u32,
    /// The vault file name, flags and all — `starred` reads `\Flagged` off it.
    /// A JMAP record's is `message_store::flags_name` of its row.
    pub filename: String,
    /// `messages.message_id`, when the index has it (dedupe key for I2).
    pub message_id: Option<String>,
    pub from_addr_lc: String,
    /// To+Cc+Bcc, `\n`-joined lowercase `"Name <addr>"` (or bare address)
    /// lines, as `commit_batch` writes it — split and normalized by the caller.
    pub to_lc: String,
    /// Original-case subject, read out of `row_json` (only `subject_lc` is
    /// indexed lowercase).
    pub subject: String,
    pub snippet: Option<String>,
    pub date_utc: i64,
    pub attachments: Vec<NoteAttachment>,
}

/// The indexed rows of these messages of one account (`(vault_dir, uid)`), as
/// hits: what a list row is assembled from. One the index has not read is left out.
pub fn hits_at(conn: &rusqlite::Connection, account: &str, messages: &[(String, u32)]) -> Result<Vec<SearchHit>, String> {
    let mut st = conn
        .prepare_cached(
            "SELECT filename, flags, message_id, row_json, snippet, date_utc, id FROM messages WHERE account_id = ?1 AND vault_dir = ?2 AND uid = ?3",
        )
        .map_err(|e| e.to_string())?;
    let mut hits = Vec::with_capacity(messages.len());
    for (vault_dir, uid) in messages {
        let found = st.query_row(rusqlite::params![account, vault_dir, uid], |r| {
            Ok(SearchHit {
                account_id: account.to_owned(),
                vault_dir: vault_dir.clone(),
                uid: *uid,
                filename: crate::message_store::flags_name(&r.get::<_, String>(0)?, &r.get::<_, String>(1)?),
                message_id: r.get(2)?,
                row_json: r.get(3)?,
                snippet: r.get(4)?,
                date_utc: r.get(5)?,
                row_id: r.get(6)?,
                body_matched: false,
                attach_matched: false,
                seen: None,
            })
        });
        match found {
            Ok(hit) => hits.push(hit),
            Err(rusqlite::Error::QueryReturnedNoRows) => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(hits)
}

/// Every message any of `own` (normalized identities) sent, across every
/// account this index holds. Narrows on `from_addr_lc` and a non-empty
/// `to_lc` only — the index has no column to filter recipients by identity,
/// so `is_note_to_self` re-checks the full rule against the returned row.
pub fn notes_to_self_candidates(
    conn: &rusqlite::Connection,
    own: &std::collections::HashSet<String>,
) -> Result<Vec<NoteCandidate>, String> {
    if own.is_empty() {
        return Ok(Vec::new());
    }
    let marks = own.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT id, account_id, vault_dir, uid, filename, message_id, from_addr_lc, to_lc, row_json, snippet, date_utc, flags \
         FROM messages WHERE from_addr_lc IN ({marks}) AND to_lc != '' ORDER BY date_utc DESC"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let mut rows = stmt.query(rusqlite::params_from_iter(own.iter())).map_err(|e| e.to_string())?;
    let mut candidates = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let row_id: i64 = row.get(0).map_err(|e| e.to_string())?;
        let row_json: String = row.get(8).map_err(|e| e.to_string())?;
        let subject = serde_json::from_str::<serde_json::Value>(&row_json)
            .ok()
            .and_then(|v| v.get("subject").and_then(|s| s.as_str()).map(String::from))
            .unwrap_or_default();
        candidates.push(NoteCandidate {
            row_id,
            account_id: row.get(1).map_err(|e| e.to_string())?,
            vault_dir: row.get(2).map_err(|e| e.to_string())?,
            uid: row.get(3).map_err(|e| e.to_string())?,
            filename: crate::message_store::flags_name(
                &row.get::<_, String>(4).map_err(|e| e.to_string())?,
                &row.get::<_, String>(11).map_err(|e| e.to_string())?,
            ),
            message_id: row.get(5).map_err(|e| e.to_string())?,
            from_addr_lc: row.get(6).map_err(|e| e.to_string())?,
            to_lc: row.get(7).map_err(|e| e.to_string())?,
            subject,
            snippet: row.get(9).map_err(|e| e.to_string())?,
            date_utc: row.get(10).map_err(|e| e.to_string())?,
            attachments: Vec::new(),
        });
    }
    for candidate in &mut candidates {
        candidate.attachments = note_attachments(conn, candidate.row_id)?;
    }
    Ok(candidates)
}

fn note_attachments(conn: &rusqlite::Connection, row_id: i64) -> Result<Vec<NoteAttachment>, String> {
    let mut stmt = conn
        .prepare("SELECT filename, mime, part_index FROM attachments WHERE message_row = ?1 ORDER BY part_index")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([row_id], |r| Ok(NoteAttachment { filename: r.get(0)?, mime: r.get(1)?, part_index: r.get(2)? }))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

pub fn fts_string(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

pub fn plan_query(query: &str) -> MatchPlan {
    let q = query.replace('"', " ").split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    if q.is_empty() {
        return MatchPlan::default();
    }
    let terms: Vec<&str> = q.split(' ').collect();
    let long: Vec<&str> = terms.iter().copied().filter(|t| t.chars().count() >= 3).collect();
    let cjk_short: Vec<&str> =
        terms.iter().copied().filter(|t| t.chars().count() < 3 && t.chars().any(is_cjk)).collect();
    let mut plan = MatchPlan::default();
    if long.is_empty() && cjk_short.is_empty() {
        plan.like = Some(q.clone());
        plan.needles = vec![q];
        return plan;
    }
    if q.chars().count() >= 3 {
        plan.whole = Some(fts_string(&q));
    }
    plan.cjk = cjk_short.iter().map(|t| fts_string(&cjk_units(t))).collect();
    plan.needles =
        std::iter::once(q.clone()).chain(long.iter().chain(cjk_short.iter()).map(|t| t.to_string())).collect();
    plan
}

/// A query written with `&&` / `||`, as a view's word groups are saved:
/// `jasinskio && 14a-37 || mindaugo 30`. Words joined by `&&` must all
/// appear; groups joined by `||` are alternatives. `None` when the query has
/// neither operator, which keeps the plain query on `plan_query`.
/// ponytail: one level only, an OR of ANDs; parentheses are decoration, not
/// nesting. Parse a tree if views ever need `a && (b || c)`.
pub fn boolean_groups(query: &str) -> Option<Vec<Vec<String>>> {
    if !query.contains("&&") && !query.contains("||") {
        return None;
    }
    Some(
        query
            .split("||")
            .map(|group| {
                group
                    .split("&&")
                    .map(|word| word.replace(['(', ')', '"'], " ").split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase())
                    .filter(|word| !word.is_empty())
                    .collect::<Vec<_>>()
            })
            .filter(|group| !group.is_empty())
            .collect(),
    )
}

/// The query as groups, however it is written: `&&` / `||` as above, else one
/// group of its words, all of which a match holds, in any order. A quoted run
/// (`"registru centras"`) is one phrase; an unclosed quote runs to the end.
pub fn word_groups(query: &str) -> Vec<Vec<String>> {
    boolean_groups(query).unwrap_or_else(|| {
        let words: Vec<String> = query
            .split('"')
            .enumerate()
            .flat_map(|(i, run)| {
                let words: Vec<&str> = run.split_whitespace().collect();
                if i % 2 == 1 { vec![words.join(" ")] } else { words.into_iter().map(str::to_string).collect() }
            })
            .filter(|word| !word.is_empty())
            .collect();
        if words.is_empty() { Vec::new() } else { vec![words] }
    })
}

/// A sender filter as groups: `a && b || c`, the notation the query words use.
/// Every name in a group must match the sender, any one group is enough.
/// Without an operator the whole text is one name, spaces and all.
pub fn sender_groups(sender: &str) -> Vec<Vec<String>> {
    let sender = sender.trim();
    if sender.is_empty() {
        return Vec::new();
    }
    boolean_groups(sender).unwrap_or_else(|| vec![vec![sender.to_string()]])
}

/// A name in the `attachments` table holding `?`. The attachment's TEXT is in
/// `msg_fts.attach`; its file name is not, so a word written in a name
/// (`invoice-4471.pdf`) needs this second look. Uncorrelated, like the FTS
/// probes, so it runs once per query.
const FILENAME_SQL: &str = "m.id IN (SELECT message_row FROM attachments WHERE filename LIKE ? ESCAPE '\\')";

/// One `&&` word as a WHERE clause. A word of 3+ characters is a phrase the
/// trigram index must hold, so `mindaugo 30` needs the `30` too. A two-letter
/// Latin word is too short for a trigram on its own, so it is also looked for
/// with the space or line break before it (`" 30"`, `"\n30"`), which finds the
/// house number in "Mindaugo g. 30" but not the tail of "130".
/// ponytail: left boundary only, so `30` also matches "300"; a whole-word match
/// needs a unicode61 index over Latin text, which means a reindex.
fn word_clause(word: &str, args: &mut Vec<Value>) -> String {
    if word.chars().count() >= 3 {
        args.push(Value::Text(fts_string(word)));
        args.push(Value::Text(like_pattern(word)));
        return format!("(m.id IN (SELECT rowid FROM msg_fts WHERE msg_fts MATCH ?) OR {FILENAME_SQL})");
    }
    if word.chars().any(is_cjk) {
        args.push(Value::Text(fts_string(&cjk_units(word))));
        args.push(Value::Text(like_pattern(word)));
        return format!("(m.id IN (SELECT rowid FROM msg_cjk WHERE msg_cjk MATCH ?) OR {FILENAME_SQL})");
    }
    for _ in 0..3 {
        args.push(Value::Text(like_pattern(word)));
    }
    let headers = "m.subject_lc LIKE ? ESCAPE '\\' OR m.from_addr_lc LIKE ? ESCAPE '\\' OR m.from_name_lc LIKE ? ESCAPE '\\'";
    // One character plus its boundary is still under a trigram: headers only.
    if word.chars().count() < 2 {
        args.push(Value::Text(like_pattern(word)));
        return format!("({headers} OR {FILENAME_SQL})");
    }
    args.push(Value::Text(format!("{} OR {}", fts_string(&format!(" {word}")), fts_string(&format!("\n{word}")))));
    args.push(Value::Text(like_pattern(word)));
    format!("({headers} OR m.id IN (SELECT rowid FROM msg_fts WHERE msg_fts MATCH ?) OR {FILENAME_SQL})")
}

/// `%`, `_` and `\` in a LIKE operand, taken literally.
fn like_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

/// "The sender is one of these", exact. A name with an `@` is a whole address;
/// one without is a domain and takes its subdomains (`billing.acme.test` is
/// `acme.test`, `cme.test` is not). A substring of either never matches, which
/// is what keeps `n@x.test` from finding `ann@x.test`. None when no name is
/// left once blanks and a leading `@` are gone.
fn sender_clause(names: &[String], args: &mut Vec<Value>) -> Option<String> {
    let mut branches: Vec<&str> = Vec::new();
    for name in names {
        let name = name.trim().trim_start_matches('@').to_lowercase();
        if name.is_empty() {
            continue;
        }
        if name.contains('@') {
            branches.push("m.from_addr_lc = ?");
            args.push(Value::Text(name));
        } else {
            branches.push("(m.from_addr_lc LIKE ? ESCAPE '\\' OR m.from_addr_lc LIKE ? ESCAPE '\\')");
            args.push(Value::Text(format!("%@{}", like_escape(&name))));
            args.push(Value::Text(format!("%.{}", like_escape(&name))));
        }
    }
    (!branches.is_empty()).then(|| format!("({})", branches.join(" OR ")))
}

/// What a view's recipient text asks for: several addresses or domains with
/// commas between them, or the whole text when a part is neither, as in a name
/// (`Doe, John`). `recipientTexts` in `src/utils/recipientGroups.js` is its twin.
fn recipient_texts(text: &str) -> Vec<String> {
    let parts: Vec<&str> = text.split([',', ';']).map(str::trim).filter(|part| !part.is_empty()).collect();
    if parts.iter().all(|part| part.contains(['@', '.'])) {
        parts.into_iter().map(String::from).collect()
    } else {
        vec![text.trim().to_string()]
    }
}

/// The messages with any of `texts` among their receivers, as a substring.
fn to_clause(texts: &[String], args: &mut Vec<Value>) -> Option<String> {
    let mut branches = Vec::new();
    for text in texts {
        // A row indexed before `to_lc` existed has none, and falling back
        // to every address on the message is what this filter used to do:
        // looser, but never emptier than before a reindex.
        branches.push("(m.to_lc LIKE ? ESCAPE '\\' OR (m.to_lc = '' AND m.addrs_lc LIKE ? ESCAPE '\\'))");
        let pattern = like_pattern(&text.trim().to_lowercase());
        args.push(Value::Text(pattern.clone()));
        args.push(Value::Text(pattern));
    }
    (!branches.is_empty()).then(|| format!("({})", branches.join(" OR ")))
}

/// The messages sent to any of `names`, whole addresses only. Receivers are
/// stored one per line, `name <address>` or the bare address, so with the
/// brackets read as line ends an address is a whole line. A row indexed before
/// `to_lc` existed has them in `addrs_lc`, after the sender's own line.
fn recipient_clause(names: &[String], args: &mut Vec<Value>) -> Option<String> {
    let mut branches: Vec<&str> = Vec::new();
    for name in names {
        let name = name.trim().to_lowercase();
        if name.is_empty() {
            continue;
        }
        branches.push(
            "instr(char(10) || replace(replace(CASE WHEN m.to_lc <> '' THEN m.to_lc \
             ELSE substr(m.addrs_lc || char(10), instr(m.addrs_lc || char(10), char(10))) END, \
             '<', char(10)), '>', char(10)) || char(10), ?) > 0",
        );
        args.push(Value::Text(format!("\n{name}\n")));
    }
    (!branches.is_empty()).then(|| format!("({})", branches.join(" OR ")))
}

fn like_pattern(s: &str) -> String {
    format!("%{}%", s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))
}

/// The FTS probes that say whether one column carries a matched term.
/// Column names are literals from this file, never request text.
fn column_queries(plan: &MatchPlan, column: &str) -> Vec<(&'static str, String)> {
    let mut queries: Vec<(&'static str, String)> = Vec::new();
    if let Some(whole) = &plan.whole {
        queries.push(("msg_fts", format!("{column} : {whole}")));
    }
    // A LIKE plan's one needle is the header text, never a body probe.
    for needle in plan.needles.iter().skip(usize::from(plan.like.is_some())).filter(|needle| needle.chars().count() >= 3) {
        let query = format!("{column} : {}", fts_string(needle));
        if !queries.iter().any(|(table, existing)| *table == "msg_fts" && *existing == query) {
            queries.push(("msg_fts", query));
        }
    }
    for cjk in &plan.cjk {
        queries.push(("msg_cjk", format!("{column} : {cjk}")));
    }
    queries
}

fn column_match_sql(queries: &[(&'static str, String)]) -> String {
    if queries.is_empty() {
        return "0".to_string();
    }
    queries
        .iter()
        // Uncorrelated on purpose: FTS5 runs the MATCH once. A correlated
        // `EXISTS (... WHERE rowid = m.id ...)` re-probes per row (~30x slower at 50k).
        .map(|(table, _)| format!("m.id IN (SELECT rowid FROM {table} WHERE {table} MATCH ?)"))
        .collect::<Vec<_>>()
        .join(" OR ")
}

/// The WHERE clause (over `messages m`), its bound values in order, and the
/// match plan the page's snippet and column probes read. Every reader of a
/// request goes through here, so a filter means the same thing in each.
fn where_clause(conn: &rusqlite::Connection, req: &SearchRequest) -> Result<(String, Vec<Value>, MatchPlan), String> {
    // One word, or one phrase, stays on `plan_query`.
    let groups = boolean_groups(&req.query)
        .or_else(|| Some(word_groups(&req.query.to_lowercase())).filter(|groups| groups.iter().any(|words| words.len() > 1)));
    let plan = match &groups {
        // Every word is a needle, so a hit's snippet and body/attachment
        // probes see whichever group matched.
        Some(groups) => {
            let words: Vec<String> = groups.iter().flatten().cloned().collect();
            MatchPlan {
                cjk: words
                    .iter()
                    .filter(|w| w.chars().count() < 3 && w.chars().any(is_cjk))
                    .map(|w| fts_string(&cjk_units(w)))
                    .collect(),
                needles: words,
                ..MatchPlan::default()
            }
        }
        None => plan_query(&req.query),
    };
    // `clauses` and `args` grow together: every `?` is pushed with its value.
    let (mut clauses, mut args): (Vec<String>, Vec<Value>) = if req.account_ids.is_empty() {
        (vec!["m.account_id = ?".into()], vec![Value::Text(req.account_id.clone())])
    } else {
        (
            vec![format!("m.account_id IN ({})", vec!["?"; req.account_ids.len()].join(","))],
            req.account_ids.iter().cloned().map(Value::Text).collect(),
        )
    };

    if let Some(groups) = &groups {
        // Only operators and no words is no text filter at all.
        if !groups.is_empty() {
            let any: Vec<String> = groups
                .iter()
                .map(|group| {
                    let all: Vec<String> = group.iter().map(|word| word_clause(word, &mut args)).collect();
                    format!("({})", all.join(" AND "))
                })
                .collect();
            clauses.push(format!("({})", any.join(" OR ")));
        }
    } else if let Some(like) = &plan.like {
        clauses.push(format!(
            "(m.subject_lc LIKE ? ESCAPE '\\' OR m.from_addr_lc LIKE ? ESCAPE '\\' OR m.from_name_lc LIKE ? ESCAPE '\\' OR {FILENAME_SQL})"
        ));
        for _ in 0..4 {
            args.push(Value::Text(like_pattern(like)));
        }
    } else if plan.whole.is_some() || !plan.cjk.is_empty() {
        let mut branches: Vec<String> = Vec::new();
        if let Some(w) = &plan.whole {
            branches.push("m.id IN (SELECT rowid FROM msg_fts WHERE msg_fts MATCH ?)".into());
            args.push(Value::Text(w.clone()));
        }
        // A query too short for a trigram is a lone CJK word; a longer one is
        // read as typed, as one phrase.
        if plan.whole.is_none() {
            let all: Vec<String> = plan.cjk.iter().map(|_| "m.id IN (SELECT rowid FROM msg_cjk WHERE msg_cjk MATCH ?)".to_string()).collect();
            branches.push(format!("({})", all.join(" AND ")));
            args.extend(plan.cjk.iter().cloned().map(Value::Text));
        }
        // The same words in an attachment's file name, where a separator is
        // not a space (`invoice 4471` is `Invoice-4471.pdf`): the whole query,
        // or every word of it.
        branches.push(FILENAME_SQL.into());
        args.push(Value::Text(like_pattern(&plan.needles[0])));
        let words: Vec<&String> = plan.needles.iter().skip(1).filter(|n| **n != plan.needles[0]).collect();
        if !words.is_empty() {
            branches.push(format!("({})", vec![FILENAME_SQL; words.len()].join(" AND ")));
            args.extend(words.iter().map(|w| Value::Text(like_pattern(w))));
        }
        clauses.push(format!("({})", branches.join(" OR ")));
    }

    if let Some(boxes) = req.mailboxes.as_ref().filter(|b| !b.is_empty()) {
        clauses.push(format!("m.vault_dir IN ({})", vec!["?"; boxes.len()].join(",")));
        args.extend(boxes.iter().map(|b| Value::Text(vault_dir_name(b))));
    }
    if let Some(uid) = req.uid {
        clauses.push("m.uid = ?".into());
        args.push(Value::Integer(i64::from(uid)));
    }
    if !req.mailboxes_excluded.is_empty() {
        clauses.push(format!("m.vault_dir NOT IN ({})", vec!["?"; req.mailboxes_excluded.len()].join(",")));
        args.extend(req.mailboxes_excluded.iter().map(|b| Value::Text(vault_dir_name(b))));
    }
    if !req.header_only_excluded.is_empty() {
        let folders = vec!["(m.account_id = ? AND m.vault_dir = ?)"; req.header_only_excluded.len()].join(" OR ");
        clauses.push(format!("NOT (m.size = 0 AND m.mtime_ns = {} AND ({folders}))", super::reconcile::EVICTED));
        for (account, mailbox) in &req.header_only_excluded {
            args.push(Value::Text(account.clone()));
            args.push(Value::Text(vault_dir_name(mailbox)));
        }
    }
    clauses.extend(none_of(&req.gone, &mut args));
    if let Some(sender) = req.sender.as_ref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()) {
        let mut any = Vec::new();
        for group in sender_groups(&sender) {
            let mut all = Vec::new();
            for name in group {
                all.push("(m.from_addr_lc LIKE ? ESCAPE '\\' OR m.from_name_lc LIKE ? ESCAPE '\\')");
                args.push(Value::Text(like_pattern(&name)));
                args.push(Value::Text(like_pattern(&name)));
            }
            any.push(format!("({})", all.join(" AND ")));
        }
        if !any.is_empty() {
            clauses.push(format!("({})", any.join(" OR ")));
        }
    }
    if let Some(subject) = req.subject.as_ref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()) {
        // `subject_lc` is written with Rust's `to_lowercase` (reconcile.rs), as this is.
        clauses.push("m.subject_lc LIKE ? ESCAPE '\\'".into());
        args.push(Value::Text(like_pattern(&subject)));
    }
    if let Some(from) = req.date_from {
        clauses.push("m.date_utc >= ?".into());
        args.push(Value::Integer(from));
    }
    if let Some(to) = req.date_to {
        clauses.push("m.date_utc <= ?".into());
        args.push(Value::Integer(to));
    }
    if req.has_attachments {
        clauses.push("m.has_attachments = 1".into());
    }
    for (letter, wanted) in [('F', req.starred), ('R', req.answered)] {
        let Some(wanted) = wanted else { continue };
        clauses.push(format!("instr(m.flags, '{letter}') {} 0", if wanted { ">" } else { "=" }));
    }
    if let Some(unread) = req.unread {
        // The header cache's read state where it has a row (`install_header_seen`),
        // the file name's where it has none.
        conn.execute_batch(HEADER_SEEN_TABLE).map_err(|e| e.to_string())?;
        clauses.push(format!("{SEEN_SQL} = {}", if unread { 0 } else { 1 }));
    }
    let texts = |text: &Option<String>| text.as_deref().map(recipient_texts).unwrap_or_default();
    for (addresses, not) in [(req.to_any.clone(), ""), (texts(&req.recipient), ""), (texts(&req.recipient_not), "NOT ")] {
        if let Some(clause) = to_clause(&addresses, &mut args) {
            clauses.push(format!("{not}{clause}"));
        }
    }
    for address in &req.from_none {
        clauses.push("m.from_addr_lc NOT LIKE ? ESCAPE '\\'".into());
        args.push(Value::Text(like_pattern(&address.trim().to_lowercase())));
    }
    if let Some(clause) = sender_clause(&req.from_any, &mut args) {
        clauses.push(clause);
    }
    if let Some(clause) = sender_clause(&req.from_not, &mut args) {
        clauses.push(format!("NOT {clause}"));
    }
    if let Some(clause) = recipient_clause(&req.to_not, &mut args) {
        clauses.push(format!("NOT {clause}"));
    }
    let excluded: Vec<&String> = req.exclude_keys.iter().filter(|key| !key.trim().is_empty()).collect();
    if !excluded.is_empty() {
        // A temp table for the same reason as `view_keys`: a view may keep
        // out more messages than a statement has parameters.
        conn.execute_batch("CREATE TEMP TABLE IF NOT EXISTS view_excluded (k TEXT PRIMARY KEY); DELETE FROM view_excluded;")
            .map_err(|e| e.to_string())?;
        let mut insert =
            conn.prepare_cached("INSERT OR IGNORE INTO temp.view_excluded(k) VALUES (?1)").map_err(|e| e.to_string())?;
        for key in excluded {
            insert.execute([key]).map_err(|e| e.to_string())?;
        }
        clauses.push(format!("{MSG_KEY_SQL} NOT IN (SELECT k FROM temp.view_excluded)"));
    }
    for term in &req.exclude_terms {
        // Normalized the way the query words are: the LIKE branch compares
        // against the `*_lc` columns.
        let term = term.replace('"', " ").split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
        if !term.is_empty() {
            let clause = word_clause(&term, &mut args);
            clauses.push(format!("NOT ({clause})"));
        }
    }
    if let Some(keys) = &req.msg_keys {
        // A temp table rather than an `IN (?, ?, ...)`: a view's identity list
        // is unbounded and SQLite's parameter limit is 999. Temp tables are
        // per-connection, and the index holds exactly one.
        conn.execute_batch("CREATE TEMP TABLE IF NOT EXISTS view_keys (k TEXT PRIMARY KEY); DELETE FROM view_keys;")
            .map_err(|e| e.to_string())?;
        {
            let mut insert =
                conn.prepare_cached("INSERT OR IGNORE INTO temp.view_keys(k) VALUES (?1)").map_err(|e| e.to_string())?;
            for key in keys {
                insert.execute([key]).map_err(|e| e.to_string())?;
            }
        }
        clauses.push(format!("{MSG_KEY_SQL} IN (SELECT k FROM temp.view_keys)"));
    }

    Ok((clauses.join(" AND "), args, plan))
}

/// A clause per `(account, server path, uids)` that leaves those messages out.
fn none_of(messages: &[(String, String, Vec<u32>)], args: &mut Vec<Value>) -> Vec<String> {
    let mut clauses = Vec::new();
    for (account, mailbox, uids) in messages.iter().filter(|(_, _, uids)| !uids.is_empty()) {
        // Numbers, not bound values: a purge can name more than SQLite binds.
        let uids = uids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        clauses.push(format!("NOT (m.account_id = ? AND m.vault_dir = ? AND m.uid IN ({uids}))"));
        args.push(Value::Text(account.clone()));
        args.push(Value::Text(vault_dir_name(mailbox)));
    }
    clauses
}

/// [`where_clause`], with one copy per message when `one_per_message` asks for
/// it: per account, or per folder of it (`per_folder`).
fn message_clause(conn: &rusqlite::Connection, req: &SearchRequest, per_folder: bool) -> Result<(String, Vec<Value>, MatchPlan), String> {
    if !req.one_per_message {
        let (mut clause, mut args, plan) = where_clause(conn, req)?;
        for left_out in none_of(&req.waiting, &mut args) {
            clause.push_str(&format!(" AND {left_out}"));
        }
        return Ok((clause, args, plan));
    }
    let (copies, found_args, plan) = where_clause(conn, &SearchRequest { unread: None, ..req.clone() })?;
    let mut args = Vec::new();
    let mut last = String::new();
    if !req.header_only_excluded.is_empty() {
        last = format!("({}), ", vec!["(m.account_id = ? AND m.vault_dir = ?)"; req.header_only_excluded.len()].join(" OR "));
        for (account, mailbox) in &req.header_only_excluded {
            args.push(Value::Text(account.clone()));
            args.push(Value::Text(vault_dir_name(mailbox)));
        }
    }
    args.extend(found_args);
    let folder = if per_folder { "m.vault_dir, " } else { "" };
    let mut clause = format!(
        "m.id IN (SELECT id FROM (SELECT m.id AS id, ROW_NUMBER() OVER (PARTITION BY m.account_id, {folder}{MSG_KEY_SQL} \
         ORDER BY {last}(m.size = 0 AND m.mtime_ns = {}), upper(m.vault_dir) <> 'INBOX', m.date_utc DESC, m.id DESC) AS copy \
         FROM messages m WHERE {copies}) WHERE copy = 1)",
        super::reconcile::EVICTED
    );
    if let Some(unread) = req.unread {
        conn.execute_batch(HEADER_SEEN_TABLE).map_err(|e| e.to_string())?;
        clause.push_str(&format!(" AND {SEEN_SQL} = {}", if unread { 0 } else { 1 }));
    }
    for left_out in none_of(&req.waiting, &mut args) {
        clause.push_str(&format!(" AND {left_out}"));
    }
    Ok((clause, args, plan))
}

/// Whether a message `m` is read: the header cache's state where it has a row
/// (`install_header_seen`), the file name's where it has none. Needs
/// `HEADER_SEEN_TABLE`.
const SEEN_SQL: &str = "COALESCE((SELECT hs.seen FROM temp.header_seen hs WHERE hs.account_id = m.account_id AND hs.vault_dir = m.vault_dir AND hs.uid = m.uid \
     AND (hs.message_id IS NULL OR NULLIF(trim(m.message_id, '<> '), '') IS NULL OR hs.message_id = trim(m.message_id, '<> '))), \
     instr(m.flags, 'S') > 0)";

/// How many messages a request finds and how many of those are unread, in one
/// statement: a view's sidebar badge. Same filters as `search`, no page.
pub fn count_with_unread(conn: &rusqlite::Connection, req: &SearchRequest) -> Result<(u64, u64), String> {
    conn.execute_batch(HEADER_SEEN_TABLE).map_err(|e| e.to_string())?;
    let (where_sql, args, _) = message_clause(conn, req, false)?;
    let (total, unread): (i64, i64) = conn
        .query_row(
            &format!("SELECT count(*), COALESCE(SUM({SEEN_SQL} = 0), 0) FROM messages m WHERE {where_sql}"),
            rusqlite::params_from_iter(args.iter()),
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    Ok((u64::try_from(total).unwrap_or(0), u64::try_from(unread).unwrap_or(0)))
}

pub fn search(conn: &rusqlite::Connection, req: &SearchRequest) -> Result<SearchPage, String> {
    let (where_sql, args, plan) = message_clause(conn, req, false)?;
    let total: i64 = conn
        .query_row(
            &format!("SELECT count(*) FROM messages m WHERE {where_sql}"),
            rusqlite::params_from_iter(args.iter()),
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;

    if req.limit == Some(0) {
        return Ok(SearchPage { hits: Vec::new(), total: u64::try_from(total).unwrap_or(0), needles: plan.needles });
    }
    // Formatted from the clamped usize only, never from request text.
    let limit = req.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let offset = req.offset;
    let body_queries = column_queries(&plan, "body");
    let attach_queries = column_queries(&plan, "attach");
    let body_match_sql = column_match_sql(&body_queries);
    let attach_match_sql = column_match_sql(&attach_queries);
    // Bound in the same order the SQL names them: the two column probes in the
    // SELECT list first, then the WHERE clause's own values.
    let mut select_args: Vec<Value> = body_queries
        .iter()
        .chain(attach_queries.iter())
        .map(|(_, query)| Value::Text(query.clone()))
        .collect();
    select_args.extend(args.iter().cloned());
    let after = match req.after {
        Some(PageKey { date, row_id }) => {
            select_args.extend([Value::Integer(date), Value::Integer(row_id)]);
            " AND (m.date_utc, m.id) < (?, ?)"
        }
        None => "",
    };
    let mut st = conn
        .prepare(&format!(
            "SELECT m.vault_dir, m.uid, m.filename, m.message_id, m.row_json, ({body_match_sql}), ({attach_match_sql}), m.date_utc, m.id, m.snippet, m.flags, m.account_id FROM messages m WHERE {where_sql}{after} ORDER BY m.date_utc DESC, m.id DESC LIMIT {limit} OFFSET {offset}"
        ))
        .map_err(|e| e.to_string())?;
    let hits = st
        .query_map(rusqlite::params_from_iter(select_args.iter()), |r| {
            let filename = crate::message_store::flags_name(&r.get::<_, String>(2)?, &r.get::<_, String>(10)?);
            Ok(SearchHit { account_id: r.get(11)?, vault_dir: r.get(0)?, uid: r.get(1)?, filename, message_id: r.get(3)?, row_json: r.get(4)?, body_matched: r.get(5)?, attach_matched: r.get(6)?, date_utc: r.get(7)?, row_id: r.get(8)?, snippet: r.get(9)?, seen: None })
        })
        .map_err(|e| e.to_string())?
        // ponytail: a row that fails to decode (uid out of u32 range) is skipped, not fatal to the page.
        .filter_map(Result::ok)
        .collect();

    Ok(SearchPage { hits, total: u64::try_from(total).unwrap_or(0), needles: plan.needles })
}

/// What to search instead of a search that found nothing (`close_match`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct CloseMatch {
    pub query: String,
    pub sender: Option<String>,
    /// The words of both, as the note over the results shows them.
    pub label: String,
}

/// How many letters a word of `len` may be off by: none under four, where
/// every other word is one letter away.
fn max_edits(len: usize) -> usize {
    match len {
        0..=3 => 0,
        4..=7 => 1,
        _ => 2,
    }
}

/// How far `word` is from the start of `token` (added, missing, wrong and
/// swapped letters, one each): the edits, how much of the token is left over,
/// and the part that matched. A search word matches inside a longer one, so a
/// misspelled one may be a beginning too. The first letter has to be right.
fn nearest(word: &[char], token: &str) -> Option<(usize, usize, String)> {
    let max = max_edits(word.len());
    // Before the copy: most tokens end here.
    if token.chars().next().as_ref() != word.first() {
        return None;
    }
    let token: Vec<char> = token.chars().collect();
    if token.len() + max < word.len() {
        return None;
    }
    let width = token.len().min(word.len() + max);
    let mut rows: Vec<Vec<usize>> = vec![(0..=width).collect()];
    for i in 1..=word.len() {
        let mut row = vec![i; width + 1];
        for j in 1..=width {
            let wrong = usize::from(word[i - 1] != token[j - 1]);
            row[j] = (rows[i - 1][j] + 1).min(row[j - 1] + 1).min(rows[i - 1][j - 1] + wrong);
            if i > 1 && j > 1 && word[i - 1] == token[j - 2] && word[i - 2] == token[j - 1] {
                row[j] = row[j].min(rows[i - 2][j - 2] + 1);
            }
        }
        rows.push(row);
    }
    let (edits, left) = (1..=width).map(|j| (rows[word.len()][j], token.len() - j)).min()?;
    (edits <= max).then(|| (edits, left, token[..token.len() - left].iter().collect()))
}

/// An account and the folders (server paths) of it a search read, `None` for all.
pub type SearchedFolders = (String, Option<Vec<String>>);

/// The search closest to one that found nothing in `scope`: each word no
/// message of those accounts holds anywhere becomes the nearest sender or
/// subject word of the folders searched. `None` when that is the search already made, and
/// for a quoted one, which is meant as typed. Numbers, short words and CJK are
/// left as they are.
/// ponytail: one scan of `messages`, so only ask once the exact search came
/// back empty; and body words are no spelling to offer (a trigram index keeps
/// no word list), they stay as typed.
pub fn close_match(conn: &rusqlite::Connection, scope: &[SearchedFolders], query: &str, sender: Option<&str>) -> Result<Option<CloseMatch>, String> {
    let accounts: Vec<&String> = scope.iter().map(|(account, _)| account).collect();
    let query = query.trim().to_lowercase();
    let sender = sender.map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    if query.contains('"') {
        return Ok(None);
    }
    let split = |c: char| !c.is_alphanumeric();
    let mut unknown: Vec<(String, Vec<char>)> = Vec::new();
    for word in query.split(split).chain(sender.iter().flat_map(|s| s.split(split))) {
        let chars: Vec<char> = word.chars().collect();
        if max_edits(chars.len()) > 0 && chars.iter().all(|&c| c.is_alphabetic() && !is_cjk(c)) && !unknown.iter().any(|(w, _)| w == word) {
            unknown.push((word.to_string(), chars));
        }
    }
    // A word some message holds, body and file names too, is spelled right.
    let marks = vec!["?"; accounts.len()].join(",");
    let mut misspelled = Vec::new();
    for (word, chars) in unknown {
        let mut args: Vec<Value> = accounts.iter().map(|account| Value::Text(account.to_string())).collect();
        let holds = word_clause(&word, &mut args);
        let found: bool = conn
            .query_row(
                &format!("SELECT EXISTS (SELECT 1 FROM messages m WHERE m.account_id IN ({marks}) AND {holds})"),
                rusqlite::params_from_iter(args.iter()),
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !found {
            misspelled.push((word, chars));
        }
    }
    let unknown = misspelled;
    // Per word, the spellings near it: edits, letters left over, how often seen.
    let mut near: std::collections::HashMap<String, std::collections::HashMap<String, (usize, usize, u64)>> = Default::default();
    if !unknown.is_empty() {
        let mut args: Vec<Value> = Vec::new();
        let mut searched: Vec<String> = Vec::new();
        for (account, folders) in scope {
            args.push(Value::Text(account.clone()));
            searched.push(match folders {
                None => "account_id = ?".into(),
                Some(folders) => {
                    args.extend(folders.iter().map(|folder| Value::Text(vault_dir_name(folder))));
                    format!("(account_id = ? AND vault_dir IN ({}))", vec!["?"; folders.len()].join(","))
                }
            });
        }
        let mut st = conn
            .prepare(&format!(
                "SELECT from_name_lc || char(10) || from_addr_lc || char(10) || subject_lc FROM messages WHERE {}",
                searched.join(" OR ")
            ))
            .map_err(|e| e.to_string())?;
        let mut rows = st.query(rusqlite::params_from_iter(args.iter())).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let text = row.get_ref(0).map_err(|e| e.to_string())?.as_str().unwrap_or_default();
            for token in text.split(split) {
                for (word, chars) in &unknown {
                    if let Some((edits, left, found)) = nearest(chars, token) {
                        let seen = near.entry(word.clone()).or_default().entry(found).or_insert((edits, left, 0));
                        seen.1 = seen.1.min(left);
                        seen.2 += 1;
                    }
                }
            }
        }
    }
    let fixes: std::collections::HashMap<&str, &str> = unknown
        .iter()
        .filter_map(|(word, _)| {
            let best = near.get(word)?.iter().min_by_key(|(found, (edits, left, seen))| (*edits, *left, std::cmp::Reverse(*seen), *found))?;
            Some((word.as_str(), best.0.as_str()))
        })
        .collect();
    let fix = |text: &str| -> String {
        text.split_inclusive(split)
            .map(|piece| {
                let word = piece.trim_end_matches(split);
                format!("{}{}", fixes.get(word).unwrap_or(&word), &piece[word.len()..])
            })
            .collect()
    };
    let close = fix(&query);
    let close_sender = sender.as_deref().map(fix);
    if close == query && close_sender == sender {
        return Ok(None);
    }
    let label = [close.replace(" && ", " "), close_sender.clone().unwrap_or_default()].join(" ").trim().to_string();
    Ok(Some(CloseMatch { query: close, sender: close_sender, label }))
}

/// Every `(account_id, vault_dir, uid)` the request matches: the same filters
/// as `search`, with no page cap, no row JSON and no snippet or column probes.
/// For a caller that needs a view's whole membership as keys, not rows to show.
/// `limit` and `offset` are ignored.
pub fn member_keys(conn: &rusqlite::Connection, req: &SearchRequest) -> Result<Vec<(String, String, u32)>, String> {
    let (where_sql, args, _) = where_clause(conn, req)?;
    let mut st = conn
        .prepare(&format!("SELECT m.account_id, m.vault_dir, m.uid FROM messages m WHERE {where_sql}"))
        .map_err(|e| e.to_string())?;
    let rows = st
        .query_map(rusqlite::params_from_iter(args.iter()), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| e.to_string())?
        // Same as `search`: a row whose uid does not decode is skipped.
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

/// How many messages a request finds in each `(account_id, vault_dir)`: the
/// folders a view's mail sits in, and with `with_unread` how many of those are
/// unread (else 0). Same filters as `search`, no page cap.
pub fn folder_counts(conn: &rusqlite::Connection, req: &SearchRequest, with_unread: bool) -> Result<Vec<(String, String, u64, u64)>, String> {
    if with_unread {
        conn.execute_batch(HEADER_SEEN_TABLE).map_err(|e| e.to_string())?;
    }
    let (where_sql, args, _) = message_clause(conn, req, true)?;
    let unread_sql = if with_unread { format!("COALESCE(SUM({SEEN_SQL} = 0), 0)") } else { "0".to_string() };
    let mut st = conn
        .prepare(&format!(
            "SELECT m.account_id, m.vault_dir, COUNT(*), {unread_sql} FROM messages m WHERE {where_sql} GROUP BY m.account_id, m.vault_dir"
        ))
        .map_err(|e| e.to_string())?;
    let rows = st
        .query_map(rusqlite::params_from_iter(args.iter()), |r| {
            Ok((r.get(0)?, r.get(1)?, u64::try_from(r.get::<_, i64>(2)?).unwrap_or(0), u64::try_from(r.get::<_, i64>(3)?).unwrap_or(0)))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

/// Who sent what a request finds, most mail first: the senders to offer a
/// person who wants to keep some of them out of a view. Same filters as
/// `search`, no page cap. `limit` is clamped to `MAX_LIMIT`.
pub fn sender_counts(conn: &rusqlite::Connection, req: &SearchRequest, limit: usize) -> Result<Vec<SenderSuggestion>, String> {
    let (where_sql, args, _) = message_clause(conn, req, false)?;
    let limit = limit.clamp(1, MAX_LIMIT);
    // The display name lives only in `row_json`; one row that is not JSON must
    // not fail the lot.
    let mut st = conn
        .prepare(&format!(
            "SELECT m.from_addr_lc,
                    MAX(CASE WHEN json_valid(m.row_json) THEN COALESCE(json_extract(m.row_json, '$.from.name'), '') ELSE '' END),
                    COUNT(*)
             FROM messages m WHERE {where_sql} AND m.from_addr_lc != ''
             GROUP BY m.from_addr_lc ORDER BY COUNT(*) DESC, m.from_addr_lc LIMIT {limit}"
        ))
        .map_err(|e| e.to_string())?;
    let rows = st
        .query_map(rusqlite::params_from_iter(args.iter()), |r| {
            Ok(SenderSuggestion { address: r.get(0)?, name: r.get(1)?, count: u64::try_from(r.get::<_, i64>(2)?).unwrap_or(0) })
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

/// A sender the index has seen, or a whole domain (`@acme.test`, no name).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct SenderSuggestion {
    pub address: String,
    pub name: String,
    pub count: u64,
}

/// What a view's sender field can offer for `prefix`, read off the rows the
/// view itself runs on. Best first: the address starts with it, then a word of
/// the name, then the domain, then anywhere; more mail first within each. A
/// sender word matches as a substring, so a domain is a valid word too: it is
/// offered as `@domain` when the prefix is one (`@ac`) or a domain starts with
/// it. No `accounts` is every account.
/// ponytail: one scan of `messages` per (debounced) keystroke; index
/// `from_addr_lc` if a large vault makes it slow.
pub fn suggest_senders(
    conn: &rusqlite::Connection,
    accounts: &[String],
    prefix: &str,
    limit: usize,
) -> Result<Vec<SenderSuggestion>, String> {
    suggest_senders_in(conn, accounts, &[], prefix, limit)
}

/// `suggest_senders`, limited to rows filed in `mailboxes` (server paths,
/// sanitized like a search's). None is every folder. A search that reads one
/// folder offers only the senders it can find there: the account's own
/// address lives on its Sent mail, and picking it for an inbox search finds
/// nothing.
pub fn suggest_senders_in(
    conn: &rusqlite::Connection,
    accounts: &[String],
    mailboxes: &[String],
    prefix: &str,
    limit: usize,
) -> Result<Vec<SenderSuggestion>, String> {
    let p = prefix.trim().to_lowercase();
    if p.is_empty() {
        return Ok(Vec::new());
    }
    // The display name lives only in `row_json`; one row that is not JSON
    // must not fail the lot.
    let mut sql = String::from(
        "SELECT from_addr_lc,
                MAX(CASE WHEN json_valid(row_json) THEN COALESCE(json_extract(row_json, '$.from.name'), '') ELSE '' END),
                COUNT(*)
         FROM messages
         WHERE from_addr_lc != '' AND NOT (from_addr_lc = ?2 AND from_name_lc = 'unknown') AND (instr(from_addr_lc, ?1) > 0 OR instr(from_name_lc, ?1) > 0)",
    );
    if !accounts.is_empty() {
        sql += &format!(" AND account_id IN ({})", vec!["?"; accounts.len()].join(", "));
    }
    if !mailboxes.is_empty() {
        sql += &format!(" AND vault_dir IN ({})", vec!["?"; mailboxes.len()].join(", "));
    }
    sql += " GROUP BY from_addr_lc";
    // Mail with no From (`imap::is_missing_sender`) is nobody to pick.
    let args: Vec<Value> = [p.clone(), crate::imap::NO_SENDER.to_string()]
        .into_iter()
        .chain(accounts.iter().cloned())
        .chain(mailboxes.iter().map(|b| vault_dir_name(b)))
        .map(Value::Text)
        .collect();
    let mut st = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows: Vec<(String, String, u64)> = st
        .query_map(rusqlite::params_from_iter(args.iter()), |r| {
            Ok((r.get(0)?, r.get(1)?, u64::try_from(r.get::<_, i64>(2)?).unwrap_or(0)))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    // `ann@ac` is a local part being typed, not a domain.
    let domain_query = match p.find('@') {
        Some(0) => Some(&p[1..]),
        Some(_) => None,
        None => Some(p.as_str()),
    };
    let domain_of = |address: &str| address.rsplit_once('@').map(|(_, d)| d.to_string()).filter(|d| !d.is_empty());
    let mut domains: std::collections::BTreeMap<String, u64> = std::collections::BTreeMap::new();
    let mut ranked: Vec<(u8, SenderSuggestion)> = Vec::new();
    for (address, name, count) in rows {
        let domain = domain_of(&address);
        let domain_hit = matches!((domain_query, &domain), (Some(q), Some(d)) if d.starts_with(q));
        if domain_hit {
            *domains.entry(format!("@{}", domain.unwrap_or_default())).or_default() += count;
        }
        let name_lc = name.to_lowercase();
        let rank = if address.starts_with(&p) {
            0
        } else if name_lc.starts_with(&p) || name_lc.split_whitespace().any(|word| word.starts_with(&p)) {
            1
        } else if domain_hit {
            2
        } else {
            3
        };
        ranked.push((rank, SenderSuggestion { address, name, count }));
    }
    let domain_rank = if p.starts_with('@') { 0 } else { 2 };
    ranked.extend(
        domains.into_iter().map(|(address, count)| (domain_rank, SenderSuggestion { address, name: String::new(), count })),
    );
    ranked.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.count.cmp(&a.1.count)).then_with(|| a.1.address.cmp(&b.1.address)));
    Ok(ranked.into_iter().take(limit).map(|(_, s)| s).collect())
}

/// A word or phrase seen in a subject or attachment name, and how many
/// distinct messages carry it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct TermSuggestion {
    pub term: String,
    pub count: u64,
}

/// The view editor's query-field typeahead: words and phrases starting with
/// `prefix`, best (most messages) first, paged by `offset`/`limit`.
///
/// Sources are `messages.subject_lc` and `attachments.filename`; the search
/// bar's own list (`suggest_search`) adds the start of each message's text.
/// ponytail: the FTS tables are contentless, so words deeper in a body need a
/// `unicode61` vocab table (a schema bump + reindex); add it if this gap is felt.
///
/// `subject_lc` is written with Rust's `to_lowercase` (see `reconcile.rs`), so
/// it can be matched against a Rust-lowercased `prefix` directly. Attachment
/// filenames keep their original case: SQLite's `lower()` only folds ASCII, so
/// filtering non-ASCII prefixes in SQL would miss matches — the scoped
/// filenames are fetched as-is and matched in Rust instead.
/// ponytail: recomputed with one full scan per (debounced) keystroke; add an
/// index or a vocab table if a large vault makes it slow.
pub fn suggest_terms(
    conn: &rusqlite::Connection,
    accounts: &[String],
    prefix: &str,
    offset: usize,
    limit: usize,
) -> Result<Vec<TermSuggestion>, String> {
    Ok(ranked_terms(conn, accounts, prefix, false)?.into_iter().skip(offset).take(limit).collect())
}

/// The newest-indexed messages whose bodies one keystroke reads words from.
const BODY_TERM_ROWS: usize = 500;

/// Every term for `prefix`, best first. `bodies` adds words from the start of
/// the message text (`messages.snippet`, the only body text kept).
fn ranked_terms(conn: &rusqlite::Connection, accounts: &[String], prefix: &str, bodies: bool) -> Result<Vec<TermSuggestion>, String> {
    let p = prefix.trim().to_lowercase();
    if p.chars().count() < 2 {
        return Ok(Vec::new());
    }
    let account_args: Vec<Value> = accounts.iter().cloned().map(Value::Text).collect();
    let account_filter =
        if accounts.is_empty() { String::new() } else { format!(" AND account_id IN ({})", vec!["?"; accounts.len()].join(", ")) };

    let subject_sql = format!("SELECT id, subject_lc FROM messages WHERE subject_lc != '' AND instr(subject_lc, ?1) > 0{account_filter}");
    let subject_args: Vec<Value> = std::iter::once(Value::Text(p.clone())).chain(account_args.iter().cloned()).collect();
    let mut st = conn.prepare(&subject_sql).map_err(|e| e.to_string())?;
    let subjects: Vec<(i64, String)> = st
        .query_map(rusqlite::params_from_iter(subject_args.iter()), |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();
    drop(st);

    let mut attach_filter = if accounts.is_empty() { String::new() } else { format!(" AND m.account_id IN ({})", vec!["?"; accounts.len()].join(", ")) };
    let mut attach_args = account_args.clone();
    // SQLite's `lower()` folds ASCII only, so an ASCII prefix can narrow the
    // names in SQL (the word-boundary check below still decides); any other
    // prefix reads every name, as before.
    if p.is_ascii() {
        attach_filter += " AND instr(lower(a.filename), ?) > 0";
        attach_args.push(Value::Text(p.clone()));
    }
    let attach_sql = format!(
        "SELECT a.message_row, a.filename FROM attachments a JOIN messages m ON m.id = a.message_row WHERE a.filename != ''{attach_filter}"
    );
    let mut st = conn.prepare(&attach_sql).map_err(|e| e.to_string())?;
    let attachments: Vec<(i64, String)> = st
        .query_map(rusqlite::params_from_iter(attach_args.iter()), |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();
    drop(st);

    // A term counts once per message even if it shows up twice (subject and
    // an attachment, or twice in the subject), so terms are collected per
    // message first and counted after.
    let mut per_message: std::collections::HashMap<i64, std::collections::HashSet<String>> = std::collections::HashMap::new();
    for (id, subject_lc) in &subjects {
        per_message.entry(*id).or_default().extend(term_occurrences(subject_lc, &p));
    }
    for (id, filename) in &attachments {
        per_message.entry(*id).or_default().extend(term_occurrences(&filename.to_lowercase(), &p));
    }
    // The trigram index needs three characters. It walks the matches newest row
    // first and stops at the cap, so a common word costs no more than a rare one.
    if bodies && p.chars().count() >= 3 {
        let scope = if accounts.is_empty() { String::new() } else { format!(" AND m.account_id IN ({})", vec!["?"; accounts.len()].join(", ")) };
        let sql = format!(
            "SELECT m.id, m.snippet FROM msg_fts f CROSS JOIN messages m ON m.id = f.rowid
             WHERE f.msg_fts MATCH ? AND m.snippet IS NOT NULL{scope} ORDER BY f.rowid DESC LIMIT {BODY_TERM_ROWS}"
        );
        let args = std::iter::once(Value::Text(format!("body : {}", fts_string(&p)))).chain(account_args.iter().cloned());
        let mut st = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = st
            .query_map(rusqlite::params_from_iter(args), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        for (id, text) in rows.filter_map(Result::ok) {
            per_message.entry(id).or_default().extend(term_occurrences(&text.to_lowercase(), &p));
        }
    }
    let mut counts: std::collections::HashMap<String, u64> = std::collections::HashMap::new();
    for terms in per_message.values() {
        for term in terms {
            *counts.entry(term.clone()).or_default() += 1;
        }
    }

    let mut ranked: Vec<TermSuggestion> = counts.into_iter().map(|(term, count)| TermSuggestion { term, count }).collect();
    // Total order (count, then term) so paging by offset never skips or repeats a row.
    ranked.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.term.cmp(&b.term)));
    Ok(ranked)
}

/// One entry of the search bar's typeahead: a sender (the bar offers it as a
/// `from:` tag) or a word or phrase from subjects, attachment names and
/// the start of the message text.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SearchSuggestion {
    Sender { address: String, name: String, count: u64 },
    Term { term: String, count: u64 },
}

/// The search bar's typeahead for `prefix`: senders first, then words, at
/// most `limit` in all. When both kinds have more than enough, each gets half;
/// otherwise the one with more fills what the other leaves. Each list keeps
/// its own ranking (`suggest_senders`, `suggest_terms`), and both are already
/// one entry per address or word.
pub fn suggest_search(
    conn: &rusqlite::Connection,
    accounts: &[String],
    mailboxes: &[String],
    prefix: &str,
    limit: usize,
) -> Result<Vec<SearchSuggestion>, String> {
    if limit == 0 || prefix.trim().is_empty() {
        return Ok(Vec::new());
    }
    let senders = suggest_senders_in(conn, accounts, mailboxes, prefix, limit)?;
    let terms = ranked_terms(conn, accounts, prefix, true)?;
    let sender_room = senders.len().min((limit / 2).max(limit.saturating_sub(terms.len())));
    let term_room = terms.len().min(limit - sender_room);
    Ok(senders
        .into_iter()
        .take(sender_room)
        .map(|s| SearchSuggestion::Sender { address: s.address, name: s.name, count: s.count })
        .chain(terms.into_iter().take(term_room).map(|t| SearchSuggestion::Term { term: t.term, count: t.count }))
        .collect())
}

/// The newest message date of each requested folder, in milliseconds (`date_utc` is seconds).
/// One index seek per folder on `messages_scope`, never a GROUP BY over the account: the index is
/// exclusive to its sweep and a whole-account scan would hold it. A folder with no rows is left out.
pub fn newest_for_mailboxes(
    conn: &rusqlite::Connection,
    account_id: &str,
    vault_dirs: &[String],
) -> Result<Vec<(String, i64)>, String> {
    let mut stmt = conn
        .prepare_cached("SELECT MAX(date_utc) FROM messages WHERE account_id = ?1 AND vault_dir = ?2")
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for dir in vault_dirs {
        let newest: Option<i64> = stmt.query_row((account_id, dir.as_str()), |r| r.get(0)).map_err(|e| e.to_string())?;
        if let Some(secs) = newest {
            out.push((dir.clone(), secs.saturating_mul(1000)));
        }
    }
    Ok(out)
}

/// Every occurrence of `prefix` in `text` (both already lowercase) that
/// starts at a word boundary, extended to the end of the word the prefix ends
/// in: "inv" in "invoice #12" yields "invoice"; "quarterly re" in "quarterly
/// report 2025" yields "quarterly report". "voice" does not match "invoice"
/// (the match does not start at a boundary).
fn term_occurrences(text: &str, prefix: &str) -> Vec<String> {
    let mut out = Vec::new();
    if prefix.is_empty() {
        return out;
    }
    let mut search_from = 0;
    while let Some(rel) = text[search_from..].find(prefix) {
        let start = search_from + rel;
        let at_boundary = text[..start].chars().next_back().is_none_or(|c| !c.is_alphanumeric());
        if at_boundary {
            let mut end = start + prefix.len();
            for c in text[end..].chars() {
                if !c.is_alphanumeric() {
                    break;
                }
                end += c.len_utf8();
            }
            out.push(text[start..end].to_string());
        }
        // Advance past the first char of this match (not just one byte: it
        // may be multi-byte) so the next `find` starts on a char boundary.
        search_from = start + text[start..].chars().next().map_or(1, |c| c.len_utf8());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::maildir::INFO_PREFIX;
    use crate::search_index::{db, reconcile::*, SharedConn};
    use std::sync::Mutex;

    #[test]
    fn column_match_sql_is_uncorrelated() {
        let sql = column_match_sql(&[("msg_fts", "body : \"a\"".into()), ("msg_cjk", "body : \"b\"".into())]);
        assert_eq!(sql.matches("m.id IN (SELECT rowid FROM").count(), 2);
        assert!(!sql.contains("rowid = m.id") && !sql.contains("EXISTS"), "correlated FTS probe is per-row slow: {sql}");
        assert_eq!(column_match_sql(&[]), "0");
    }

    #[test]
    fn plan_routes_terms() {
        let p = plan_query("  body of Luke message 12 ");
        assert_eq!(p.whole.as_deref(), Some("\"body of luke message 12\""));
        assert!(p.cjk.is_empty() && p.like.is_none());

        let p = plan_query("会議");
        assert_eq!(p.whole, None);
        assert_eq!(p.cjk, vec!["\"会 議\"".to_string()]);

        let p = plan_query("hi");
        assert_eq!(p.like.as_deref(), Some("hi"));
        assert!(p.whole.is_none());

        assert_eq!(plan_query("   "), MatchPlan::default());
    }

    #[test]
    fn one_word_query_matches_once() {
        let p = plan_query("Invoice");
        assert_eq!(p.whole.as_deref(), Some("\"invoice\""));
        let p = plan_query("invoice 4471");
        assert_eq!(p.whole.as_deref(), Some("\"invoice 4471\""), "the words stay one phrase");
    }

    #[test]
    fn plan_never_passes_fts_syntax_through() {
        let p = plan_query("NEAR(a b) \"x\" OR y* col:z");
        for s in p.whole.iter() {
            // every token is inside a double-quoted string; no bare operators
            let outside: String = s.split('"').step_by(2).collect();
            assert!(outside.chars().all(|c| c == ' ' || "AND".contains(c)), "{s}");
        }
    }

    fn eml(subject: &str, from: &str, date: &str, body: &str) -> String {
        // Declared charset: without it mailparse decodes the body as us-ascii (= windows-1252), so CJK/diacritic bodies turn to mojibake.
        format!("From: {from}\r\nTo: me@x.test\r\nSubject: {subject}\r\nDate: {date}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{body}\r\n")
    }

    fn parse(raw: &[u8], _uid: u32, _n: &str) -> Option<IndexDoc> {
        let m = mailparse::parse_mail(raw).ok()?;
        let h = |k: &str| m.headers.iter().find(|x| x.get_key().eq_ignore_ascii_case(k)).map(|x| x.get_value());
        let from = h("From").unwrap_or_default();
        Some(IndexDoc {
            message_id: h("Message-ID"),
            date_utc: h("Date").and_then(|d| mailparse::dateparse(&d).ok()),
            from_addr: from.clone(), from_name: String::new(),
            // The production parser merges From, To, Cc, Bcc and Reply-To into
            // `addrs`, and keeps the recipients on their own in `to_addrs`.
            addrs: vec![from, h("To").unwrap_or_default()],
            to_addrs: h("To").into_iter().collect(),
            subject: h("Subject").unwrap_or_default(),
            body_text: m.get_body().unwrap_or_default(),
            has_attachments: h("X-Has-Attachment").is_some(),
            ..Default::default()
        })
    }

    /// The production parser's sender: the bare address in `from_addr`, the
    /// display name in `from_name` and in the row JSON.
    fn addressed_parse(raw: &[u8], uid: u32, name: &str) -> Option<IndexDoc> {
        let mut doc = parse(raw, uid, name)?;
        let from = mailparse::addrparse(&doc.from_addr).ok()?.extract_single_info()?;
        doc.row_json = serde_json::json!({ "from": { "name": from.display_name.clone().unwrap_or_default(), "address": from.addr } }).to_string();
        doc.from_name = from.display_name.unwrap_or_default();
        doc.from_addr = from.addr;
        Some(doc)
    }

    fn fixture() -> (tempfile::TempDir, SharedConn) {
        fixture_with(&parse)
    }

    /// `fixture` indexed the way production indexes a sender.
    fn addressed_fixture() -> (tempfile::TempDir, SharedConn) {
        fixture_with(&addressed_parse)
    }

    fn fixture_with(parse: ParseFn) -> (tempfile::TempDir, SharedConn) {
        indexed(parse, [
            ("luke", "INBOX", 1, eml("Luke message 1", "Ann <ann@x.test>", "Mon, 07 Sep 2026 10:00:00 +0000", "Body of luke message 1 for luke@mock.test.")),
            ("luke", "INBOX", 2, eml("Invoice PO 4471", "Billing <billing@acme.test>", "Tue, 08 Sep 2026 10:00:00 +0000", "please find attached")),
            ("luke", "Projects_2026", 1, eml("明日の会議について", "Ken <ken@x.test>", "Wed, 09 Sep 2026 10:00:00 +0000", "資料を添付します")),
            ("luke", "INBOX", 3, eml("Réunion budget", "Zoé <zoe@x.test>", "Thu, 10 Sep 2026 10:00:00 +0000", "Ünïcödé naïve")),
            ("vader", "INBOX", 1, eml("Vader message 1", "Sid <sid@x.test>", "Fri, 11 Sep 2026 10:00:00 +0000", "Body of vader message 1 and luke message 1 quoted")),
        ])
    }

    /// Mail files written to a vault and indexed the way production does.
    fn indexed(parse: ParseFn, files: impl IntoIterator<Item = (&'static str, &'static str, u32, String)>) -> (tempfile::TempDir, SharedConn) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let db = Mutex::new(Some(db::open(&root).unwrap()));
        for (acct, dir, uid, content) in files {
            let cur = root.join("Maildir").join(acct).join(dir).join("cur");
            std::fs::create_dir_all(&cur).unwrap();
            std::fs::write(cur.join(format!("{uid}{INFO_PREFIX}.eml")), format!("Message-ID: <{acct}.{dir}.{uid}@x.test>\r\n{content}")).unwrap();
        }
        for (a, d) in list_vault_dirs(&root.join("Maildir")).unwrap() {
            reconcile_mailbox(&db, &root.join("Maildir"), &a, &d, IndexConfig { bodies: true, attachments: false, image_text: false }, parse, &|| true, &mut |_| {}).unwrap();
        }
        (tmp, db)
    }

    /// The fixture's files are all `:2,` with no flags, so a flag filter is
    /// tested by renaming one the way a star does and reconciling again.
    fn star(tmp: &tempfile::TempDir, db: &SharedConn, acct: &str, dir: &str, uid: u32, letters: &str) {
        let root = tmp.path().to_path_buf();
        let cur = root.join("Maildir").join(acct).join(dir).join("cur");
        std::fs::rename(cur.join(format!("{uid}{INFO_PREFIX}.eml")), cur.join(format!("{uid}{INFO_PREFIX}{letters}.eml"))).unwrap();
        reconcile_mailbox(db, &root.join("Maildir"), acct, dir, IndexConfig { bodies: true, attachments: false, image_text: false }, &parse, &|| true, &mut |_| {}).unwrap();
    }

    /// `close_match` on the fixture index, as `(query, sender, label)`.
    fn close(db: &SharedConn, account: &str, query: &str, sender: Option<&str>) -> Option<(String, Option<String>, String)> {
        let g = crate::search_index::lock(db);
        close_match(g.as_ref().unwrap(), &[(account.to_string(), None)], query, sender).unwrap().map(|m| (m.query, m.sender, m.label))
    }

    #[test]
    fn a_misspelled_word_becomes_the_closest_sender_or_subject_word() {
        let (_tmp, db) = indexed(&addressed_parse, [
            ("luke", "INBOX", 1, eml("Your invoices for May", "TaliesynD <notifications@github.test>", "Mon, 07 Sep 2026 10:00:00 +0000", "x")),
            ("vader", "INBOX", 1, eml("Tailesyn", "Sid <sid@x.test>", "Mon, 07 Sep 2026 10:00:00 +0000", "x")),
        ]);
        let query = |q: &str| close(&db, "luke", q, None).map(|m| m.0);
        assert!(uids(&db, req("luke", "tailesyn")).is_empty(), "the exact search finds nothing");
        assert_eq!(query("tailesyn").as_deref(), Some("taliesyn"), "swapped letters, the name only partly typed");
        assert_eq!(uids(&db, req("luke", "taliesyn")).len(), 1);
        assert_eq!(query("Invocie").as_deref(), Some("invoice"), "a subject word too");
        assert_eq!(query("tailesyn && invocie").as_deref(), Some("taliesyn && invoice"), "joiners stay");
        assert_eq!(close(&db, "luke", "", Some("tailesyn")), Some((String::new(), Some("taliesyn".into()), "taliesyn".into())), "the from: filter");
        // Another account's mail is no spelling to offer, and neither is a word that is there.
        assert_eq!(query("taliesyn"), None);
        // Nothing near, too short to judge, or a number: left alone.
        for word in ["kubernetes", "myy", "4471", "a4471b", ""] {
            assert_eq!(query(word), None, "{word}");
        }
    }

    #[test]
    fn words_apart_need_no_closer_words() {
        let (_tmp, db) = addressed_fixture();
        assert_eq!(uids(&db, req("luke", "invoice billing")), vec![("INBOX".to_string(), 2)]);
        assert_eq!(close(&db, "luke", "invoice billing", None), None);
        assert_eq!(close(&db, "luke", "invocie billing", None).unwrap().0, "invoice billing");
        assert_eq!(close(&db, "luke", "\"invoice billing\"", None), None, "a quoted phrase is meant as typed");
        assert_eq!(close(&db, "luke", "\"invocie\"", None), None, "and so is a quoted word");
    }

    #[test]
    fn a_word_only_a_body_or_a_recipient_holds_is_spelled_right() {
        let (_tmp, db) = indexed(&addressed_parse, [
            ("luke", "INBOX", 1, eml("Contact form", "Acme <hello@acme.test>", "Mon, 07 Sep 2026 10:00:00 +0000", "The signed contract")),
        ]);
        assert_eq!(close(&db, "luke", "acme contract", None), None, "not contact");
    }

    #[test]
    fn close_words_come_from_the_folders_searched() {
        let mail = |subject: &str| eml(subject, "Ann <ann@x.test>", "Mon, 07 Sep 2026 10:00:00 +0000", "x");
        let (_tmp, db) = indexed(&addressed_parse, [
            ("luke", "INBOX", 1, mail("Quarterly")),
            ("luke", "Archive_2026", 1, mail("Quartelly")),
        ]);
        let within = |folder: &str, query: &str| {
            let g = crate::search_index::lock(&db);
            close_match(g.as_ref().unwrap(), &[("luke".into(), Some(vec![folder.into()]))], query, None).unwrap().map(|m| m.query)
        };
        assert_eq!(within("INBOX", "quartelry").as_deref(), Some("quarterly"));
        assert_eq!(within("Archive/2026", "quartelry").as_deref(), Some("quartelly"));
        assert_eq!(within("INBOX", "quartelly"), None, "spelled right, only filed elsewhere");
    }

    #[test]
    fn an_excluded_mailbox_is_left_out_whatever_else_matched() {
        let (_tmp, db) = fixture();
        let all = uids(&db, req("luke", ""));
        let kept = uids(&db, SearchRequest { mailboxes_excluded: vec!["Projects/2026".into()], ..req("luke", "") });
        assert_eq!(all.len(), 4);
        assert_eq!(kept.len(), 3);
        assert!(!kept.iter().any(|(dir, _)| dir == "Projects_2026"));
    }

    /// The search box's `subject:`: words in the subject line only, never
    /// the body or the sender. Built from JSON, the way the daemon reads it.
    #[test]
    fn subject_narrows_to_the_subject_line() {
        let (_tmp, db) = fixture();
        let by = |subject: &str| -> SearchRequest {
            serde_json::from_value(serde_json::json!({ "accountId": "luke", "query": "", "subject": subject })).unwrap()
        };
        assert_eq!(uids(&db, by("invoice")), vec![("INBOX".to_string(), 2)]);
        assert_eq!(uids(&db, by("PO 4471")), vec![("INBOX".to_string(), 2)], "a phrase, any case");
        assert!(uids(&db, by("attached")).is_empty(), "a word only in the body is not in the subject");
        assert!(uids(&db, by("billing")).is_empty(), "nor is the sender");
        assert_eq!(uids(&db, by("  ")).len(), 4, "a blank subject asks for nothing");
    }

    #[test]
    fn starred_narrows_to_the_flagged_messages() {
        let (tmp, db) = fixture();
        star(&tmp, &db, "luke", "INBOX", 2, "FS");
        let hits = uids(&db, SearchRequest { starred: Some(true), ..req("luke", "") });
        assert_eq!(hits, vec![("INBOX".to_string(), 2)]);
    }

    #[test]
    fn unread_is_the_absence_of_the_seen_flag() {
        let (tmp, db) = fixture();
        star(&tmp, &db, "luke", "INBOX", 2, "S");
        let unread = uids(&db, SearchRequest { unread: Some(true), ..req("luke", "") });
        assert!(!unread.contains(&("INBOX".to_string(), 2)), "uid 2 has been seen");
        assert_eq!(unread.len(), 3, "the other three luke messages are unread");
        let read = uids(&db, SearchRequest { unread: Some(false), ..req("luke", "") });
        assert_eq!(read, vec![("INBOX".to_string(), 2)]);
    }

    /// The read state a caller installs (the header cache's) wins over the
    /// file's, per message; a message it names no state for keeps the file's,
    /// and so does one whose Message-ID the state's contradicts (a reissued
    /// uid). It applies to the connection until the next `install_header_seen`.
    #[test]
    fn unread_prefers_the_installed_header_state_over_the_file_flags() {
        let (tmp, db) = fixture();
        star(&tmp, &db, "luke", "INBOX", 2, "S");
        let seen = |uid: u32, seen: bool, id: Option<&str>| HeaderSeen {
            account_id: "luke".into(), vault_dir: "INBOX".into(), uid, seen, message_id: id.map(str::to_string),
        };
        let install = |rows: &[HeaderSeen]| {
            let g = crate::search_index::lock(&db);
            install_header_seen(g.as_ref().unwrap(), rows).unwrap();
        };
        // uid 2: read by its file, unread on the server. uid 1: the reverse.
        install(&[seen(2, false, Some("luke.INBOX.2@x.test")), seen(1, true, None)]);
        let unread = uids(&db, SearchRequest { unread: Some(true), ..req("luke", "") });
        assert!(unread.contains(&("INBOX".to_string(), 2)), "the server says uid 2 is unread");
        assert!(!unread.contains(&("INBOX".to_string(), 1)), "the server says uid 1 is read (no Message-ID to contradict)");
        assert_eq!(unread.len(), 3, "uid 3 and the Projects message have no installed state: their files say unread");
        let read = uids(&db, SearchRequest { unread: Some(false), ..req("luke", "") });
        assert_eq!(read, vec![("INBOX".to_string(), 1)]);

        // The header at uid 1 is another message now: its state is not this file's.
        install(&[seen(1, true, Some("someone.else@x.test"))]);
        let read = uids(&db, SearchRequest { unread: Some(false), ..req("luke", "") });
        assert_eq!(read, vec![("INBOX".to_string(), 2)], "a Message-ID mismatch leaves the file flags in charge");

        // An effective row first, so clearing is what the last assertion tests.
        install(&[seen(1, true, None)]);
        let mut read = uids(&db, SearchRequest { unread: Some(false), ..req("luke", "") });
        read.sort();
        assert_eq!(read, vec![("INBOX".to_string(), 1), ("INBOX".to_string(), 2)], "uid 1 is read on the server");
        install(&[]);
        let read = uids(&db, SearchRequest { unread: Some(false), ..req("luke", "") });
        assert_eq!(read, vec![("INBOX".to_string(), 2)], "installing nothing puts the file flags back in charge");
    }

    /// A view's badge: how much it finds and how much of that is unread, in
    /// one statement, under the same read state the `unread` filter takes.
    #[test]
    fn count_with_unread_counts_the_total_and_its_unread_part_together() {
        let (tmp, db) = fixture();
        star(&tmp, &db, "luke", "INBOX", 2, "S");
        let count = |req: SearchRequest| {
            let g = crate::search_index::lock(&db);
            count_with_unread(g.as_ref().unwrap(), &req).unwrap()
        };
        assert_eq!(count(req("luke", "")), (4, 3), "uid 2 is read, the other three are not");
        {
            let g = crate::search_index::lock(&db);
            install_header_seen(g.as_ref().unwrap(), &[HeaderSeen {
                account_id: "luke".into(), vault_dir: "INBOX".into(), uid: 1, seen: true, message_id: None,
            }])
            .unwrap();
        }
        assert_eq!(count(req("luke", "")), (4, 2), "the installed read state wins over the file's");
        let mut folders = {
            let g = crate::search_index::lock(&db);
            folder_counts(g.as_ref().unwrap(), &req("luke", ""), true).unwrap()
        };
        folders.sort();
        assert_eq!(folders, vec![
            ("luke".to_string(), "INBOX".to_string(), 3, 1),
            ("luke".to_string(), "Projects_2026".to_string(), 1, 1),
        ]);
        let g = crate::search_index::lock(&db);
        let plain = folder_counts(g.as_ref().unwrap(), &req("luke", ""), false).unwrap();
        assert!(plain.iter().all(|(_, _, _, unread)| *unread == 0), "not asked, not counted");
    }

    #[test]
    fn answered_filters_on_the_replied_flag() {
        let (tmp, db) = fixture();
        star(&tmp, &db, "luke", "INBOX", 1, "RS");
        assert_eq!(uids(&db, SearchRequest { answered: Some(true), ..req("luke", "") }), vec![("INBOX".to_string(), 1)]);
        let unanswered = uids(&db, SearchRequest { answered: Some(false), ..req("luke", "") });
        assert_eq!(unanswered.len(), 3);
    }

    #[test]
    fn to_any_matches_a_recipient_the_message_carries() {
        let (_tmp, db) = fixture();
        assert_eq!(uids(&db, SearchRequest { to_any: vec!["me@x.test".into()], ..req("luke", "") }).len(), 4);
        assert!(uids(&db, SearchRequest { to_any: vec!["nobody@x.test".into()], ..req("luke", "") }).is_empty());
        // Adding "To me" in the editor must never widen the saved `to:` filter.
        let both = SearchRequest {
            recipient: Some("nobody@x.test".into()),
            to_any: vec!["me@x.test".into()],
            ..req("luke", "")
        };
        assert!(uids(&db, both).is_empty());
    }

    #[test]
    fn a_views_recipient_takes_several_and_is_not_finds_exactly_the_rest() {
        let (_tmp, db) = addressed_fixture();
        let set = |uid: u32, to: &str| {
            crate::search_index::lock(&db).as_ref().unwrap()
                .execute("UPDATE messages SET to_lc = ?1 WHERE account_id = 'luke' AND vault_dir = 'INBOX' AND uid = ?2", rusqlite::params![to, uid]).unwrap();
        };
        set(1, "shop <shop@mine.test>");
        set(2, "bob@else.test\nbank@other.test");
        set(3, "doe, john <list@news.test>");
        let is = |to: &str| uids(&db, SearchRequest { recipient: Some(to.into()), ..req("luke", "") });
        let is_not = |to: &str| uids(&db, SearchRequest { recipient_not: Some(to.into()), ..req("luke", "") });
        let inbox = |uid: u32| ("INBOX".to_string(), uid);
        assert_eq!(is("@mine.test"), vec![inbox(1)]);
        let both = is(" @Mine.test, @other.test; ");
        assert!(both.len() == 2 && both.contains(&inbox(1)) && both.contains(&inbox(2)), "{both:?}");
        assert_eq!(is("Doe, John"), vec![inbox(3)], "a comma inside a name is no list");
        let all = uids(&db, req("luke", ""));
        for to in ["@mine.test", "@mine.test, @other.test", "mine.test", "Doe, John"] {
            let (yes, no) = (is(to), is_not(to));
            assert_eq!(yes.len() + no.len(), all.len(), "{to}");
            assert!(yes.iter().all(|hit| !no.contains(hit)), "{to}");
        }
        assert_eq!(is_not(" , ").len(), all.len(), "a blank is no rule");
    }

    /// "Addressed to me" must not mean "mentions me": every message carries its
    /// own sender among its addresses, so a filter that read them all would
    /// hand a person their own Sent folder.
    #[test]
    fn to_any_is_the_recipients_not_the_sender() {
        let (_tmp, db) = fixture();
        assert!(
            uids(&db, SearchRequest { to_any: vec!["ann@x.test".into()], ..req("luke", "") }).is_empty(),
            "ann sent uid 1, she did not receive it"
        );
    }

    #[test]
    fn from_none_drops_the_senders_it_names() {
        let (_tmp, db) = fixture();
        let hits = uids(&db, SearchRequest { from_none: vec!["billing@acme.test".into()], ..req("luke", "") });
        assert!(!hits.contains(&("INBOX".to_string(), 2)));
        assert_eq!(hits.len(), 3);
    }

    #[test]
    fn from_any_is_the_whole_address_never_a_piece_of_it() {
        let (_tmp, db) = addressed_fixture();
        let only = |names: &[&str]| uids(&db, SearchRequest { from_any: names.iter().map(|n| n.to_string()).collect(), ..req("luke", "") });
        assert_eq!(only(&["ann@x.test"]), vec![("INBOX".to_string(), 1)]);
        assert!(only(&["n@x.test"]).is_empty(), "a tail of ann@x.test is not ann");
        assert!(only(&["ann"]).is_empty(), "a bare word is a domain, and ann is not one");
        assert_eq!(only(&["ann@x.test", "billing@acme.test"]).len(), 2, "any one of the named");
        assert_eq!(only(&["ANN@X.TEST "]).len(), 1, "case and padding do not matter");
    }

    #[test]
    fn from_any_a_domain_takes_its_senders_not_look_alikes() {
        let (_tmp, db) = addressed_fixture();
        let only = |name: &str| uids(&db, SearchRequest { from_any: vec![name.into()], ..req("luke", "") });
        assert_eq!(only("acme.test"), vec![("INBOX".to_string(), 2)]);
        assert_eq!(only("@acme.test"), vec![("INBOX".to_string(), 2)], "a leading @ is the same domain");
        assert!(only("cme.test").is_empty(), "a tail of a domain is not that domain");
        assert_eq!(only("x.test").len(), 3, "ann, ken and zoe");
    }

    #[test]
    fn from_not_drops_an_address_or_a_whole_domain() {
        let (_tmp, db) = addressed_fixture();
        let kept = |names: &[&str]| uids(&db, SearchRequest { from_not: names.iter().map(|n| n.to_string()).collect(), ..req("luke", "") });
        assert_eq!(kept(&["ann@x.test"]).len(), 3);
        assert_eq!(kept(&["n@x.test"]).len(), 4, "a tail of an address drops nobody");
        let no_x = kept(&["x.test"]);
        assert_eq!(no_x, vec![("INBOX".to_string(), 2)], "only acme is left");
    }

    #[test]
    fn to_not_drops_mail_to_the_whole_address_never_a_piece_of_it() {
        let (_tmp, db) = addressed_fixture();
        let set = |sql: &str| {
            crate::search_index::lock(&db).as_ref().unwrap().execute_batch(sql).unwrap();
        };
        // Both shapes `addr_text` writes, as `commit_batch` joins them.
        set("UPDATE messages SET to_lc = 'me@x.test' || char(10) || 'ann lee <ann_lee@x.test>' WHERE account_id = 'luke' AND vault_dir = 'INBOX' AND uid = 2");
        set("UPDATE messages SET to_lc = 'bob <bob@x.test>' || char(10) || 'ann.lee@x.test' WHERE account_id = 'luke' AND vault_dir = 'INBOX' AND uid = 3");
        let kept = |names: &[&str]| uids(&db, SearchRequest { to_not: names.iter().map(|n| n.to_string()).collect(), ..req("luke", "") });
        let two = ("INBOX".to_string(), 2);
        let three = ("INBOX".to_string(), 3);
        let named = kept(&[" Ann_Lee@X.test "]);
        assert!(!named.contains(&two), "a named second receiver counts, in any case");
        assert_eq!(named.len(), 3, "an underscore is no wildcard: {named:?}");
        let bare = kept(&["ann.lee@x.test"]);
        assert!(!bare.contains(&three), "a bare receiver counts");
        assert_eq!(bare.len(), 3);
        assert_eq!(kept(&["lee@x.test"]).len(), 4, "a tail of an address drops nothing");
        assert_eq!(kept(&["", " "]).len(), 4, "a blank is no rule");
        assert_eq!(kept(&["zoe@x.test"]).len(), 4, "zoe sent uid 3, she did not receive it");
    }

    /// A row indexed before `to_lc` existed holds its receivers only in
    /// `addrs_lc`, after the sender's own line.
    #[test]
    fn to_not_reads_an_old_rows_receivers_but_not_its_sender() {
        let (_tmp, db) = addressed_fixture();
        crate::search_index::lock(&db).as_ref().unwrap().execute_batch(
            "UPDATE messages SET to_lc = '', addrs_lc = 'ann <ann@x.test>' || char(10) || 'bob <bob@x.test>' WHERE account_id = 'luke' AND vault_dir = 'INBOX' AND uid = 1;
             UPDATE messages SET to_lc = '', addrs_lc = 'ann <ann@x.test>' WHERE account_id = 'luke' AND vault_dir = 'INBOX' AND uid = 2;",
        ).unwrap();
        let kept = |name: &str| uids(&db, SearchRequest { to_not: vec![name.into()], ..req("luke", "") });
        let after_bob = kept("bob@x.test");
        assert!(!after_bob.contains(&("INBOX".to_string(), 1)));
        assert_eq!(after_bob.len(), 3);
        assert_eq!(kept("ann@x.test").len(), 4, "ann only sent them");
    }

    #[test]
    fn exclude_keys_drop_exactly_the_messages_named() {
        let (_tmp, db) = addressed_fixture();
        let kept = uids(&db, SearchRequest { exclude_keys: vec!["luke.INBOX.2@x.test".into()], ..req("luke", "") });
        assert_eq!(kept.len(), 3);
        assert!(!kept.contains(&("INBOX".to_string(), 2)));
        let none = uids(&db, SearchRequest { exclude_keys: vec!["nobody@x.test".into()], ..req("luke", "") });
        assert_eq!(none.len(), 4, "a key nobody holds drops nothing");
    }

    #[test]
    fn sender_counts_read_the_senders_of_what_the_request_finds() {
        let (_tmp, db) = addressed_fixture();
        let g = crate::search_index::lock(&db);
        let conn = g.as_ref().unwrap();
        let all = sender_counts(conn, &req("luke", ""), 10).unwrap();
        assert_eq!(all.len(), 4);
        assert!(all.iter().all(|s| s.count == 1));
        let billing = sender_counts(conn, &req("luke", "invoice"), 10).unwrap();
        assert_eq!(billing, vec![SenderSuggestion { address: "billing@acme.test".into(), name: "Billing".into(), count: 1 }]);
        let capped = sender_counts(conn, &req("luke", ""), 2).unwrap();
        assert_eq!(capped.len(), 2);
    }

    #[test]
    fn exclude_terms_drop_the_messages_that_hold_them() {
        let (_tmp, db) = fixture();
        let all = uids(&db, req("luke", ""));
        assert_eq!(all.len(), 4);
        // A body word, a subject word and a sender, in any case.
        let kept = uids(&db, SearchRequest { exclude_terms: vec!["ATTACHED".into()], ..req("luke", "") });
        assert!(!kept.contains(&("INBOX".to_string(), 2)), "uid 2's body says attached: {kept:?}");
        assert_eq!(kept.len(), 3);
        let kept = uids(&db, SearchRequest { exclude_terms: vec!["budget".into(), "zoe@x.test".into()], ..req("luke", "") });
        assert!(!kept.contains(&("INBOX".to_string(), 3)));
        assert_eq!(kept.len(), 3);
        // A phrase, a short word that only a header holds, and one no message has.
        let kept = uids(&db, SearchRequest { exclude_terms: vec!["\"please find\"".into()], ..req("luke", "") });
        assert_eq!(kept.len(), 3);
        let kept = uids(&db, SearchRequest { exclude_terms: vec!["PO".into()], ..req("luke", "") });
        assert!(!kept.contains(&("INBOX".to_string(), 2)));
        assert_eq!(uids(&db, SearchRequest { exclude_terms: vec!["zzzz".into()], ..req("luke", "") }).len(), 4);
        // Beside a query: the count and the page bind the same arguments.
        assert_eq!(uids(&db, req("luke", "x.test")).len(), 4, "precondition: the query alone finds all four");
        let with_query = SearchRequest { exclude_terms: vec!["invoice".into()], ..req("luke", "x.test") };
        let hits = uids(&db, with_query.clone());
        assert_eq!(hits.len(), 3);
        assert!(!hits.contains(&("INBOX".to_string(), 2)));
        let g = crate::search_index::lock(&db);
        assert_eq!(search(g.as_ref().unwrap(), &with_query).unwrap().total, 3);
    }

    #[test]
    fn to_unread_and_exclude_narrow_together() {
        let (tmp, db) = fixture();
        star(&tmp, &db, "luke", "INBOX", 1, "S");
        let mut hits = uids(&db, SearchRequest {
            to_any: vec!["me@x.test".into()],
            unread: Some(true),
            exclude_terms: vec!["budget".into()],
            ..req("luke", "")
        });
        hits.sort();
        assert_eq!(hits, vec![("INBOX".to_string(), 2), ("Projects_2026".to_string(), 1)]);
    }

    /// How a view filtered by tag finds its messages: the identities come from
    /// `app.db`, the rows from here.
    #[test]
    fn msg_keys_restrict_the_result_to_those_identities() {
        let (_tmp, db) = fixture();
        let keys = vec!["luke.INBOX.2@x.test".to_string()];
        assert_eq!(uids(&db, SearchRequest { msg_keys: Some(keys), ..req("luke", "") }), vec![("INBOX".to_string(), 2)]);
    }

    #[test]
    fn a_message_with_no_message_id_is_reachable_by_its_mailbox_and_uid() {
        let (tmp, db) = fixture();
        let root = tmp.path().to_path_buf();
        let cur = root.join("Maildir/luke/INBOX/cur");
        std::fs::write(cur.join(format!("9{INFO_PREFIX}.eml")), eml("No identity", "Ann <ann@x.test>", "Mon, 07 Sep 2026 10:00:00 +0000", "body")).unwrap();
        reconcile_mailbox(&db, &root.join("Maildir"), "luke", "INBOX", IndexConfig { bodies: true, attachments: false, image_text: false }, &parse, &|| true, &mut |_| {}).unwrap();
        let keys = vec!["u:INBOX:9".to_string()];
        assert_eq!(uids(&db, SearchRequest { msg_keys: Some(keys), ..req("luke", "") }), vec![("INBOX".to_string(), 9)]);
    }

    #[test]
    fn an_empty_identity_list_matches_nothing() {
        let (_tmp, db) = fixture();
        assert!(uids(&db, SearchRequest { msg_keys: Some(Vec::new()), ..req("luke", "") }).is_empty());
    }

    fn uids(db: &SharedConn, req: SearchRequest) -> Vec<(String, u32)> {
        let g = crate::search_index::lock(db);
        search(g.as_ref().unwrap(), &req).unwrap().hits.into_iter().map(|h| (h.vault_dir, h.uid)).collect()
    }

    fn req(account: &str, q: &str) -> SearchRequest {
        SearchRequest { account_id: account.into(), query: q.into(), ..Default::default() }
    }

    /// A saved view over every account used to run one statement per account,
    /// and each statement re-ran the same uncorrelated FTS match over the
    /// whole index: on a real 19-account vault a nine-phrase view cost ~0.18s
    /// per account whatever the account held. One statement reads them all.
    #[test]
    fn one_statement_reads_every_account_it_names_newest_first() {
        let (_tmp, db) = fixture();
        let both = SearchRequest { account_ids: vec!["luke".into(), "vader".into()], ..req("", "message 1") };
        let g = crate::search_index::lock(&db);
        let page = search(g.as_ref().unwrap(), &both).unwrap();
        let got: Vec<(String, String, u32)> = page.hits.iter().map(|h| (h.account_id.clone(), h.vault_dir.clone(), h.uid)).collect();
        assert_eq!(
            got,
            vec![("vader".to_string(), "INBOX".to_string(), 1), ("luke".to_string(), "INBOX".to_string(), 1)],
            "both accounts, newest first, each hit naming its account"
        );
        assert_eq!(page.total, 2);
        let only_luke = SearchRequest { account_ids: vec!["luke".into()], ..req("vader", "message 1") };
        let page = search(g.as_ref().unwrap(), &only_luke).unwrap();
        assert_eq!(page.hits.iter().map(|h| h.account_id.as_str()).collect::<Vec<_>>(), vec!["luke"], "the list wins over account_id");
    }

    /// The sidebar's badges want a number, not a page: the page SELECT and its
    /// body/attachment probes ran again for every view, every account.
    #[test]
    fn a_zero_limit_counts_without_reading_a_page() {
        let (_tmp, db) = fixture();
        let g = crate::search_index::lock(&db);
        let page = search(g.as_ref().unwrap(), &SearchRequest { limit: Some(0), ..req("luke", "") }).unwrap();
        assert_eq!(page.total, 4);
        assert!(page.hits.is_empty(), "{:?}", page.hits);
    }

    fn coverage_fixture() -> (tempfile::TempDir, rusqlite::Connection) {
        let tmp = tempfile::tempdir().unwrap();
        let conn = db::open(tmp.path()).unwrap();
        (tmp, conn)
    }

    fn seed_scan(conn: &rusqlite::Connection, account: &str, vault_dir: &str, file_count: i64) {
        conn.execute(
            "INSERT INTO mailbox_scan (account_id, vault_dir, scanned_at, file_count) VALUES (?1, ?2, 1, ?3)",
            rusqlite::params![account, vault_dir, file_count],
        ).unwrap();
    }

    fn seed_rows(conn: &rusqlite::Connection, account: &str, vault_dir: &str, count: u32, body_state: i64) {
        for uid in 1..=count {
            conn.execute(
                "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, body_state) VALUES (?1, ?2, ?3, ?4, 1, 1, 1, ?5)",
                rusqlite::params![account, vault_dir, uid, format!("{uid}{INFO_PREFIX}.eml"), body_state],
            ).unwrap();
        }
    }

    /// A view's whole membership as keys: every filter `search` applies, and
    /// no page cap, so a folder past MAX_LIMIT comes back whole.
    #[test]
    fn member_keys_honours_the_filters_and_has_no_page_cap() {
        let (_tmp, db) = fixture();
        {
            let g = crate::search_index::lock(&db);
            let conn = g.as_ref().unwrap();
            let keys = |req: SearchRequest| {
                let mut keys = member_keys(conn, &req).unwrap();
                keys.sort();
                keys
            };
            assert_eq!(keys(req("luke", "invoice")), vec![("luke".to_string(), "INBOX".to_string(), 2)]);
            assert_eq!(keys(SearchRequest { mailboxes_excluded: vec!["Projects/2026".into()], ..req("luke", "") }).len(), 3);
            assert_eq!(
                keys(SearchRequest { msg_keys: Some(vec!["luke.INBOX.1@x.test".into()]), ..req("luke", "") }),
                vec![("luke".to_string(), "INBOX".to_string(), 1)]
            );
            assert!(keys(SearchRequest { msg_keys: Some(Vec::new()), ..req("luke", "") }).is_empty());
            // A page limit is not a membership limit.
            assert_eq!(keys(SearchRequest { limit: Some(1), offset: 1, ..req("luke", "") }).len(), 4);
            let both = keys(SearchRequest { account_ids: vec!["luke".into(), "vader".into()], ..req("", "message 1") });
            assert_eq!(
                both,
                vec![("luke".to_string(), "INBOX".to_string(), 1), ("vader".to_string(), "INBOX".to_string(), 1)]
            );
        }

        let (_tmp, conn) = coverage_fixture();
        let over = MAX_LIMIT as u32 + 100;
        conn.execute_batch("BEGIN").unwrap();
        seed_rows(&conn, "big", "INBOX", over, 0);
        seed_rows(&conn, "big", "Spam", 5, 0);
        seed_rows(&conn, "other", "INBOX", 5, 0);
        conn.execute("UPDATE messages SET flags = 'F' WHERE account_id = 'big' AND vault_dir = 'INBOX' AND uid <= 7", []).unwrap();
        conn.execute_batch("COMMIT").unwrap();
        let all = member_keys(&conn, &SearchRequest { mailboxes_excluded: vec!["Spam".into()], ..req("big", "") }).unwrap();
        assert_eq!(all.len(), over as usize, "past MAX_LIMIT, uncapped");
        assert!(all.iter().all(|(account, dir, _)| account == "big" && dir == "INBOX"));
        let starred = member_keys(&conn, &SearchRequest { starred: Some(true), ..req("big", "") }).unwrap();
        assert_eq!(starred.len(), 7);
    }

    #[test]
    fn whole_phrase_substring_matches_like_includes_did() {
        let (_t, db) = fixture();
        assert_eq!(uids(&db, req("luke", "of luke message 1")), vec![("INBOX".into(), 1)]);
        assert_eq!(uids(&db, req("luke", "voic")), vec![("INBOX".into(), 2)]);
    }

    #[test]
    fn words_match_anywhere_and_quotes_keep_a_phrase() {
        let (_t, db) = indexed(&parse, [
            ("luke", "INBOX", 1, eml("Registru centras", "Ann <ann@x.test>", "Mon, 07 Sep 2026 10:00:00 +0000", "Uzsiregistruok pas mus")),
            ("luke", "INBOX", 2, eml("Jusu uzsakymas", "Shop <shop@x.test>", "Tue, 08 Sep 2026 10:00:00 +0000", "Sutikite gauti pranesimus registruojantis, paslaugu valdymo centras")),
            ("luke", "INBOX", 3, eml("Sveiki", "Bob <bob@x.test>", "Wed, 09 Sep 2026 10:00:00 +0000", "Kreipkites i registru centras dabar")),
        ]);
        let found = |q: &str| uids(&db, req("luke", q)).into_iter().map(|(_, uid)| uid).collect::<Vec<_>>();
        // Uid 2 holds both words far apart.
        assert_eq!(found("registru centras"), [3, 2, 1]);
        assert_eq!(found("centras registru"), [3, 2, 1]);
        assert_eq!(found("centras registruojantis"), [2], "any order");
        assert_eq!(found("\"registru centras\""), [3, 1]);
        assert!(found("\"centras registru\"").is_empty(), "a quoted phrase is meant as typed");
        assert_eq!(found("\"registru centras\" dabar"), [3], "a phrase and a word");
    }

    #[test]
    fn hits_carry_the_indexed_message_id() {
        let (_t, db) = fixture();
        let g = crate::search_index::lock(&db);
        let page = search(g.as_ref().unwrap(), &req("luke", "PO 4471")).unwrap();
        let ids: Vec<Option<&str>> = page.hits.iter().map(|h| h.message_id.as_deref()).collect();
        assert_eq!(ids, vec![Some("<luke.INBOX.2@x.test>")]);
    }

    #[test]
    fn reports_body_matches_from_fts_without_loading_body_text() {
        let (_t, db) = fixture();
        let g = crate::search_index::lock(&db);
        let body = search(g.as_ref().unwrap(), &req("luke", "attached")).unwrap();
        assert_eq!(body.hits.len(), 1);
        assert!(body.hits[0].body_matched);

        let subject = search(g.as_ref().unwrap(), &req("luke", "invoice")).unwrap();
        assert_eq!(subject.hits.len(), 1);
        assert!(!subject.hits[0].body_matched);
    }

    #[test]
    fn reports_attachment_matches_separately_from_body() {
        let (_t, db) = fixture();
        let g = crate::search_index::lock(&db);
        let conn = g.as_ref().unwrap();
        // What the extraction pass leaves behind: the FTS row rewritten with
        // the attachment's text in the `attach` column.
        let id: i64 = conn
            .query_row("SELECT id FROM messages WHERE account_id='luke' AND vault_dir='INBOX' AND uid=2", [], |r| r.get(0))
            .unwrap();
        conn.execute("DELETE FROM msg_fts WHERE rowid = ?1", [id]).unwrap();
        conn.execute(
            "INSERT INTO msg_fts(rowid, subject, addrs, body, attach) VALUES (?1, 'invoice po 4471', '', 'please find attached', 'quarterly fondue budget')",
            [id],
        )
        .unwrap();

        let attach = search(conn, &req("luke", "fondue")).unwrap();
        assert_eq!(attach.hits.len(), 1);
        assert!(attach.hits[0].attach_matched, "a term only the attachment carries must be reported as an attachment match");
        assert!(!attach.hits[0].body_matched);

        let body = search(conn, &req("luke", "attached")).unwrap();
        assert_eq!(body.hits.len(), 1);
        assert!(body.hits[0].body_matched);
        assert!(!body.hits[0].attach_matched, "a body-only term must not claim the attachment");
    }

    #[test]
    fn boolean_groups_split_or_then_and() {
        assert_eq!(boolean_groups("invoice PO"), None, "no operator keeps the plain plan");
        assert_eq!(
            boolean_groups("(Jasinskio && 14a-37) || (mindaugo  30) ||"),
            Some(vec![vec!["jasinskio".to_string(), "14a-37".to_string()], vec!["mindaugo 30".to_string()]])
        );
        assert_eq!(boolean_groups("|| &&"), Some(vec![]));
        // The view editor saves a lone phrase with a trailing `||` so it stays one.
        assert_eq!(boolean_groups("quarterly report ||"), Some(vec![vec!["quarterly report".to_string()]]));
    }

    #[test]
    fn or_groups_match_either_and_words_must_all_appear() {
        let (_t, db) = fixture();
        // Group 1 needs both words; only message 1 has "luke" and "for".
        // Group 2 is the invoice. The budget mail matches neither.
        assert_eq!(
            uids(&db, req("luke", "(luke && for) || invoice")),
            vec![("INBOX".into(), 2), ("INBOX".into(), 1)]
        );
        assert!(uids(&db, req("luke", "luke && budget")).is_empty(), "AND demands every word");
        assert_eq!(uids(&db, req("luke", "zzz || 会議")), vec![("Projects_2026".into(), 1)], "short CJK word");
        assert_eq!(uids(&db, req("luke", "PO && invoice")), vec![("INBOX".into(), 2)], "short latin word");
    }

    #[test]
    fn a_word_with_a_short_number_keeps_the_number() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let db = Mutex::new(Some(db::open(&root).unwrap()));
        let cur = root.join("Maildir").join("a").join("INBOX").join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        for (uid, body) in [(1, "Deliver to Mindaugo g. 12"), (2, "Deliver to Mindaugo 30")] {
            let content = eml("Parcel", "Shop <s@x.test>", "Mon, 07 Sep 2026 10:00:00 +0000", body);
            std::fs::write(cur.join(format!("{uid}{INFO_PREFIX}.eml")), format!("Message-ID: <{uid}@x.test>\r\n{content}")).unwrap();
        }
        reconcile_mailbox(&db, &root.join("Maildir"), "a", "INBOX", IndexConfig { bodies: true, attachments: false, image_text: false }, &parse, &|| true, &mut |_| {}).unwrap();
        assert_eq!(uids(&db, req("a", "jasinskio || mindaugo 30")), vec![("INBOX".into(), 2)]);
    }

    #[test]
    fn a_short_word_after_and_matches_in_the_body_too() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let db = Mutex::new(Some(db::open(&root).unwrap()));
        let cur = root.join("Maildir").join("a").join("INBOX").join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        let bodies = [
            (1, "Deliver to Mindaugo g. 30, Vilnius"),
            (2, "Deliver to Mindaugo g. 12"),
            (3, "Deliver to Mindaugo g. 130"),
            (4, "Deliver to Mindaugo g.\r\n30 butas"),
            (5, "Deliver to Gedimino pr. 30"),
        ];
        for (uid, body) in bodies {
            let content = eml("Parcel", "Shop <s@x.test>", "Mon, 07 Sep 2026 10:00:00 +0000", body);
            std::fs::write(cur.join(format!("{uid}{INFO_PREFIX}.eml")), format!("Message-ID: <{uid}@x.test>\r\n{content}")).unwrap();
        }
        reconcile_mailbox(&db, &root.join("Maildir"), "a", "INBOX", IndexConfig { bodies: true, attachments: false, image_text: false }, &parse, &|| true, &mut |_| {}).unwrap();
        let mut got = uids(&db, req("a", "mindaugo && 30"));
        got.sort();
        // "30" after a space or at a line start; not the tail of "130".
        assert_eq!(got, vec![("INBOX".into(), 1), ("INBOX".into(), 4)]);
        // One character is below what the trigram index can hold: headers only.
        assert!(uids(&db, req("a", "mindaugo && g")).is_empty());
    }

    #[test]
    fn short_words_do_not_kill_long_ones() {
        let (_t, db) = fixture();
        assert_eq!(uids(&db, req("luke", "PO 4471")), vec![("INBOX".into(), 2)]);
    }

    #[test]
    fn accounts_never_leak_into_each_other() {
        let (_t, db) = fixture();
        assert_eq!(uids(&db, req("vader", "luke message 1")), vec![("INBOX".into(), 1)], "vader's own quote only");
        assert!(uids(&db, req("luke", "vader")).is_empty());
    }

    #[test]
    fn cjk_two_chars_and_diacritics() {
        let (_t, db) = fixture();
        assert_eq!(uids(&db, req("luke", "会議")), vec![("Projects_2026".into(), 1)]);
        assert_eq!(uids(&db, req("luke", "資料")), vec![("Projects_2026".into(), 1)]);
        assert_eq!(uids(&db, req("luke", "unicode")), vec![("INBOX".into(), 3)]);
        assert_eq!(uids(&db, req("luke", "reunion")), vec![("INBOX".into(), 3)]);
    }

    #[test]
    fn short_latin_only_query_matches_headers_not_bodies() {
        let (_t, db) = fixture();
        assert_eq!(uids(&db, req("luke", "PO")), vec![("INBOX".into(), 2)]);
    }

    #[test]
    fn filters_and_order() {
        let (_t, db) = fixture();
        let all = uids(&db, SearchRequest { account_id: "luke".into(), ..Default::default() });
        assert_eq!(all, vec![("INBOX".into(), 3), ("Projects_2026".into(), 1), ("INBOX".into(), 2), ("INBOX".into(), 1)], "newest first");
        let scoped = uids(&db, SearchRequest { account_id: "luke".into(), mailboxes: Some(vec!["Projects/2026".into()]), ..Default::default() });
        assert_eq!(scoped, vec![("Projects_2026".into(), 1)]);
        let sender = uids(&db, SearchRequest { account_id: "luke".into(), sender: Some("ACME".into()), ..Default::default() });
        assert_eq!(sender, vec![("INBOX".into(), 2)]);
        // 2026-09-08T00:00:00Z .. 2026-09-09T23:59:59Z
        let dated = uids(&db, SearchRequest { account_id: "luke".into(), date_from: Some(1788825600), date_to: Some(1788998399), ..Default::default() });
        assert_eq!(dated, vec![("Projects_2026".into(), 1), ("INBOX".into(), 2)]);
    }

    #[test]
    fn senders_combine_with_and_and_or_like_the_query_words() {
        let (_t, db) = fixture();
        let from = |sender: &str| uids(&db, SearchRequest { account_id: "luke".into(), sender: Some(sender.into()), ..Default::default() });
        assert_eq!(from("acme || ann"), vec![("INBOX".into(), 2), ("INBOX".into(), 1)], "either sender");
        assert_eq!(from("billing && acme"), vec![("INBOX".into(), 2)], "both parts of one sender");
        assert!(from("ann && acme").is_empty(), "no single sender is both");
        assert_eq!(from("ann && x.test || billing"), vec![("INBOX".into(), 2), ("INBOX".into(), 1)]);
        // No operator: one name, spaces and all, exactly as before.
        assert!(from("ann ken").is_empty());
    }

    #[test]
    fn hits_expose_internal_merge_keys_in_existing_order() {
        let (_t, db) = fixture();
        let g = crate::search_index::lock(&db);
        let page = search(g.as_ref().unwrap(), &SearchRequest { account_id: "luke".into(), ..Default::default() }).unwrap();
        assert!(page.hits.windows(2).all(|pair| (pair[0].date_utc, pair[0].row_id) >= (pair[1].date_utc, pair[1].row_id)));
        assert!(page.hits.iter().all(|hit| hit.row_id > 0));
    }

    #[test]
    fn offset_walks_past_the_first_page() {
        let (_t, db) = fixture();
        let all = uids(&db, SearchRequest { account_id: "luke".into(), ..Default::default() });
        let second = uids(&db, SearchRequest { account_id: "luke".into(), limit: Some(2), offset: 2, ..Default::default() });
        assert_eq!(second, all[2..].to_vec());
    }

    #[test]
    fn limit_caps_hits_but_total_counts_all() {
        let (_t, db) = fixture();
        let g = crate::search_index::lock(&db);
        let page = search(g.as_ref().unwrap(), &SearchRequest { account_id: "luke".into(), limit: Some(2), ..Default::default() }).unwrap();
        assert_eq!((page.hits.len(), page.total), (2, 4));
    }

    #[test]
    fn scoped_coverage_names_only_incomplete_requested_folders() {
        let (_tmp, conn) = coverage_fixture();
        seed_scan(&conn, "a", "INBOX", 2);
        seed_scan(&conn, "a", "Archive", 3);
        seed_rows(&conn, "a", "INBOX", 2, 1);
        seed_rows(&conn, "a", "Archive", 1, 1);
        seed_scan(&conn, "b", "INBOX", 50);

        let coverage = db::scope_coverage(&conn, "a", Some(&["INBOX".into(), "Archive".into()])).unwrap();
        assert_eq!((coverage.indexed, coverage.total, coverage.complete), (3, 5, false));
        assert_eq!(coverage.uncovered_vault_dirs, vec!["Archive"]);
    }

    #[test]
    fn all_scope_coverage_includes_vault_only_and_body_pending_folders() {
        let (_tmp, conn) = coverage_fixture();
        seed_scan(&conn, "a", "vault-only", 4);
        seed_scan(&conn, "a", "pending", 1);
        seed_rows(&conn, "a", "pending", 1, crate::search_index::reconcile::BODY_PENDING);
        seed_scan(&conn, "b", "other-account", 99);

        let coverage = db::scope_coverage(&conn, "a", None).unwrap();
        assert_eq!((coverage.indexed, coverage.total, coverage.complete), (0, 5, false));
        assert_eq!(coverage.uncovered_vault_dirs, vec!["pending", "vault-only"]);
    }

    #[test]
    fn explicitly_requested_folder_without_scan_row_is_uncovered() {
        let (_tmp, conn) = coverage_fixture();
        let coverage = db::scope_coverage(&conn, "a", Some(&["Missing".into()])).unwrap();
        assert_eq!((coverage.indexed, coverage.total, coverage.complete), (0, 0, false));
        assert_eq!(coverage.uncovered_vault_dirs, vec!["Missing"]);
    }

    #[test]
    fn a_requested_folder_the_vault_never_stored_settles_as_covered() {
        let (tmp, conn) = coverage_fixture();
        let maildir = tmp.path().join("Maildir");
        std::fs::create_dir_all(maildir.join("a/INBOX/cur")).unwrap();
        std::fs::create_dir_all(maildir.join("a/Drafts")).unwrap(); // no cur: nothing stored
        seed_scan(&conn, "a", "INBOX", 2);
        seed_rows(&conn, "a", "INBOX", 2, 1);

        let mut coverage = db::scope_coverage(&conn, "a", Some(&["INBOX".into(), "Drafts".into(), "Sent".into()])).unwrap();
        assert_eq!(coverage.uncovered_vault_dirs, vec!["Drafts", "Sent"]);
        db::settle_unlisted_folders(&mut coverage, &maildir, "a");
        assert_eq!((coverage.indexed, coverage.total, coverage.complete), (2, 2, true));
        assert!(coverage.uncovered_vault_dirs.is_empty());

        // An account the vault holds nothing for: every folder of it is empty.
        let mut none = db::scope_coverage(&conn, "b", Some(&["INBOX".into()])).unwrap();
        db::settle_unlisted_folders(&mut none, &maildir, "b");
        assert!(none.complete && none.uncovered_vault_dirs.is_empty());
    }

    #[test]
    fn settling_keeps_every_folder_the_disk_does_not_prove_absent() {
        let (tmp, conn) = coverage_fixture();
        let maildir = tmp.path().join("Maildir");
        // On disk, not listed yet: genuinely waiting for the indexer.
        std::fs::create_dir_all(maildir.join("a/Archive/cur")).unwrap();
        // Matches the requested `inbox` only by case.
        std::fs::create_dir_all(maildir.join("a/INBOX/cur")).unwrap();
        // Listed, but short of its files: never settled by the disk.
        seed_scan(&conn, "a", "Short", 3);
        seed_rows(&conn, "a", "Short", 1, 1);
        let scope = ["Archive".to_string(), "inbox".to_string(), "Short".to_string()];

        let mut coverage = db::scope_coverage(&conn, "a", Some(&scope)).unwrap();
        db::settle_unlisted_folders(&mut coverage, &maildir, "a");
        assert!(!coverage.complete);
        assert_eq!(coverage.uncovered_vault_dirs, vec!["Archive", "Short", "inbox"]);

        // No Maildir at all (an unplugged vault): nothing is proven absent.
        let mut unplugged = db::scope_coverage(&conn, "a", Some(&["Drafts".into()])).unwrap();
        db::settle_unlisted_folders(&mut unplugged, &tmp.path().join("gone/Maildir"), "a");
        assert_eq!(unplugged.uncovered_vault_dirs, vec!["Drafts"]);
        assert!(!unplugged.complete);
    }

    #[test]
    fn coverage_deduplicates_server_paths_that_share_a_vault_directory() {
        let (_tmp, conn) = coverage_fixture();
        seed_scan(&conn, "a", "Projects_2026", 2);
        seed_rows(&conn, "a", "Projects_2026", 2, 1);

        let coverage = db::scope_coverage(&conn, "a", Some(&["Projects/2026".into(), "Projects_2026".into()])).unwrap();
        assert_eq!((coverage.indexed, coverage.total, coverage.complete), (2, 2, true));
        assert!(coverage.uncovered_vault_dirs.is_empty());
    }

    /// Senders for the view editor's typeahead: one row per message, the
    /// display name only in `row_json`, exactly as the indexer writes them.
    fn sender_fixture(rows: &[(&str, &str, &str)]) -> (tempfile::TempDir, rusqlite::Connection) {
        let (tmp, conn) = coverage_fixture();
        for (i, (account, address, name)) in rows.iter().enumerate() {
            let uid = i as u32 + 1;
            let row = serde_json::json!({ "from": { "address": address, "name": name } }).to_string();
            conn.execute(
                "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, from_addr_lc, from_name_lc, row_json)
                 VALUES (?1, 'INBOX', ?2, ?3, 1, 1, 1, ?4, ?5, ?6)",
                rusqlite::params![account, uid, format!("{uid}{INFO_PREFIX}.eml"), address.to_lowercase(), name.to_lowercase(), row],
            )
            .unwrap();
        }
        (tmp, conn)
    }

    fn addresses(found: &[SenderSuggestion]) -> Vec<&str> {
        found.iter().map(|s| s.address.as_str()).collect()
    }

    const SENDERS: &[(&str, &str, &str)] = &[
        ("a", "ann@acme.test", "Ann Lee"),
        ("a", "ann@acme.test", "Ann Lee"),
        ("a", "billing@acme.test", "Acme Billing"),
        ("a", "billing@acme.test", "Acme Billing"),
        ("a", "billing@acme.test", "Acme Billing"),
        ("a", "zed@other.test", "Zed Acker"),
        ("a", "acorn@shop.test", ""),
        ("b", "bob@acme.test", "Bob"),
    ];

    #[test]
    fn a_sender_whose_address_starts_with_the_prefix_comes_first_with_its_name_and_count() {
        let (_t, conn) = sender_fixture(SENDERS);
        let found = suggest_senders(&conn, &[], "ann", 8).unwrap();
        assert_eq!(found[0], SenderSuggestion { address: "ann@acme.test".into(), name: "Ann Lee".into(), count: 2 });
    }

    /// Mail with no From is nobody to pick, nor is the stand-in's domain; an address under a name
    /// somebody wrote is a sender like any other.
    #[test]
    fn a_missing_sender_is_never_offered() {
        let none = ("a", crate::imap::NO_SENDER, "Unknown");
        let (_t, conn) = sender_fixture(&[none, none, ("a", "ann@unknown.test", "Ann")]);
        assert_eq!(addresses(&suggest_senders(&conn, &[], "unknown", 8).unwrap()), vec!["@unknown.test", "ann@unknown.test"]);
        let (_t, conn) = sender_fixture(&[none, ("a", crate::imap::NO_SENDER, "Bank")]);
        let found = suggest_senders(&conn, &[], "bank", 8).unwrap();
        assert_eq!((found[0].name.as_str(), found[0].count), ("Bank", 1));
    }

    #[test]
    fn a_name_matches_on_the_start_of_any_of_its_words() {
        let (_t, conn) = sender_fixture(SENDERS);
        // "lee" is nowhere in the address, only the name's second word.
        assert_eq!(addresses(&suggest_senders(&conn, &[], "Lee", 8).unwrap()), vec!["ann@acme.test"]);
    }

    #[test]
    fn address_prefix_beats_name_prefix_beats_domain_and_count_orders_within_each() {
        let (_t, conn) = sender_fixture(SENDERS);
        let found = suggest_senders(&conn, &["a".into()], "ac", 8).unwrap();
        assert_eq!(
            addresses(&found),
            vec![
                // the address starts with "ac"
                "acorn@shop.test",
                // a word of the name does: Acme Billing (3) before Zed Acker (1)
                "billing@acme.test",
                "zed@other.test",
                // the domain does: the whole domain first, it holds more mail
                "@acme.test",
                "ann@acme.test",
            ]
        );
        let domain = found.iter().find(|s| s.address == "@acme.test").unwrap();
        assert_eq!((domain.name.as_str(), domain.count), ("", 5), "a domain counts every sender under it");
    }

    #[test]
    fn a_prefix_starting_with_at_offers_the_matching_domains_first() {
        let (_t, conn) = sender_fixture(SENDERS);
        let found = suggest_senders(&conn, &["a".into()], "@ac", 8).unwrap();
        assert_eq!(found[0], SenderSuggestion { address: "@acme.test".into(), name: String::new(), count: 5 });
        assert!(!addresses(&found).contains(&"@other.test") && !addresses(&found).contains(&"@shop.test"));
    }

    #[test]
    fn a_local_part_before_the_at_offers_no_domain() {
        let (_t, conn) = sender_fixture(SENDERS);
        assert_eq!(addresses(&suggest_senders(&conn, &[], "ann@ac", 8).unwrap()), vec!["ann@acme.test"]);
    }

    #[test]
    fn only_the_accounts_asked_for_and_none_named_is_every_account() {
        let (_t, conn) = sender_fixture(SENDERS);
        assert!(suggest_senders(&conn, &["a".into()], "bob", 8).unwrap().is_empty());
        assert_eq!(addresses(&suggest_senders(&conn, &["b".into()], "bob", 8).unwrap()), vec!["bob@acme.test"]);
        assert_eq!(addresses(&suggest_senders(&conn, &[], "bob", 8).unwrap()), vec!["bob@acme.test"]);
    }

    #[test]
    fn senders_are_offered_only_from_the_folders_searched() {
        let (_t, conn) = sender_fixture(SENDERS);
        // The account's own address sits on its Sent mail, never on its Inbox.
        conn.execute(
            "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, from_addr_lc, from_name_lc, row_json)
             VALUES ('a', 'Sent', 99, '99,U=99.eml', 1, 1, 1, 'me@home.test', 'me', '{\"from\":{\"address\":\"me@home.test\",\"name\":\"Me\"}}')",
            [],
        )
        .unwrap();
        assert_eq!(addresses(&suggest_senders_in(&conn, &[], &[], "me@", 8).unwrap()), vec!["me@home.test"], "no folder named is every folder");
        assert!(suggest_senders_in(&conn, &[], &["INBOX".into()], "me@", 8).unwrap().is_empty());
        assert_eq!(addresses(&suggest_senders_in(&conn, &[], &["INBOX".into()], "ann", 8).unwrap()), vec!["ann@acme.test"]);
        assert_eq!(addresses(&suggest_senders_in(&conn, &[], &["Sent".into()], "me@", 8).unwrap()), vec!["me@home.test"]);
    }

    #[test]
    fn the_limit_caps_the_list_and_a_blank_prefix_suggests_nothing() {
        let (_t, conn) = sender_fixture(SENDERS);
        assert_eq!(suggest_senders(&conn, &[], "ac", 2).unwrap().len(), 2);
        assert!(suggest_senders(&conn, &[], "  ", 8).unwrap().is_empty());
    }

    #[test]
    fn a_row_whose_json_does_not_parse_still_suggests_its_address() {
        let (_t, conn) = sender_fixture(&[("a", "ann@acme.test", "Ann")]);
        conn.execute("UPDATE messages SET row_json = ''", []).unwrap();
        assert_eq!(
            suggest_senders(&conn, &[], "ann", 8).unwrap(),
            vec![SenderSuggestion { address: "ann@acme.test".into(), name: String::new(), count: 1 }]
        );
    }

    /// Messages for the query-field typeahead: `(account, uid, subject, attachment filenames)`.
    fn term_fixture(rows: &[(&str, u32, &str, &[&str])]) -> (tempfile::TempDir, rusqlite::Connection) {
        let (tmp, conn) = coverage_fixture();
        for (account, uid, subject, attachments) in rows {
            conn.execute(
                "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, subject_lc)
                 VALUES (?1, 'INBOX', ?2, ?3, 1, 1, 1, ?4)",
                rusqlite::params![account, uid, format!("{uid}{INFO_PREFIX}.eml"), subject.to_lowercase()],
            )
            .unwrap();
            let id = conn.last_insert_rowid();
            for (i, filename) in attachments.iter().enumerate() {
                conn.execute(
                    "INSERT INTO attachments (message_row, part_index, filename, size, state) VALUES (?1, ?2, ?3, 0, 'ok')",
                    rusqlite::params![id, i as i64, filename],
                )
                .unwrap();
            }
        }
        (tmp, conn)
    }

    fn terms(found: &[TermSuggestion]) -> Vec<&str> {
        found.iter().map(|s| s.term.as_str()).collect()
    }

    #[test]
    fn a_prefix_must_start_a_word_not_land_mid_word() {
        let (_t, conn) = term_fixture(&[("a", 1, "Invoice #12", &[])]);
        assert!(terms(&suggest_terms(&conn, &[], "voice", 0, 20).unwrap()).is_empty(), "'voice' does not match inside 'invoice'");
        assert_eq!(terms(&suggest_terms(&conn, &[], "inv", 0, 20).unwrap()), vec!["invoice"]);
    }

    #[test]
    fn a_phrase_extends_to_the_end_of_the_word_the_prefix_ends_in() {
        let (_t, conn) = term_fixture(&[("a", 1, "Quarterly report 2025", &[])]);
        assert_eq!(terms(&suggest_terms(&conn, &[], "quarterly re", 0, 20).unwrap()), vec!["quarterly report"]);
    }

    fn found_uids(conn: &rusqlite::Connection, query: &str) -> Vec<u32> {
        let req = SearchRequest { account_id: "a".into(), query: query.into(), ..Default::default() };
        let mut uids: Vec<u32> = search(conn, &req).unwrap().hits.into_iter().map(|h| h.uid).collect();
        uids.sort();
        uids
    }

    /// The typeahead offers words from attachment names, so a query written
    /// with one must find the message, whatever shape the query takes.
    #[test]
    fn a_query_finds_a_word_written_in_an_attachment_file_name() {
        let (_t, conn) = term_fixture(&[
            ("a", 1, "Hello", &["Invoice-4471.pdf"]),
            ("a", 2, "Hello", &["photo.png"]),
            ("a", 3, "Hello", &[]),
        ]);
        assert_eq!(found_uids(&conn, "invoice"), vec![1], "one long word");
        assert_eq!(found_uids(&conn, "invoice 4471"), vec![1], "every word, in the name");
        assert_eq!(found_uids(&conn, "invoice-4471.pdf"), vec![1], "the whole name");
        assert_eq!(found_uids(&conn, "invoice && 4471"), vec![1], "an && group");
        assert_eq!(found_uids(&conn, "photo || invoice"), vec![1, 2], "an || group");
        assert_eq!(found_uids(&conn, "pd"), vec![1], "a short word");
        assert!(found_uids(&conn, "receipt").is_empty());
    }

    #[test]
    fn an_excluded_word_drops_a_message_whose_attachment_name_holds_it() {
        let (_t, conn) = term_fixture(&[("a", 1, "Hello", &["invoice.pdf"]), ("a", 2, "Hello", &["photo.png"])]);
        let req = SearchRequest { account_id: "a".into(), exclude_terms: vec!["invoice".into()], ..Default::default() };
        let uids: Vec<u32> = search(&conn, &req).unwrap().hits.into_iter().map(|h| h.uid).collect();
        assert_eq!(uids, vec![2]);
    }

    #[test]
    fn a_message_counts_once_even_when_the_term_is_in_both_subject_and_an_attachment() {
        let (_t, conn) = term_fixture(&[("a", 1, "Invoice attached", &["invoice.pdf"]), ("a", 2, "Another invoice", &[])]);
        assert_eq!(suggest_terms(&conn, &[], "invoice", 0, 20).unwrap(), vec![TermSuggestion { term: "invoice".into(), count: 2 }]);
    }

    #[test]
    fn attachment_filenames_are_a_source() {
        let (_t, conn) = term_fixture(&[("a", 1, "no match here", &["receipt.pdf"])]);
        assert_eq!(terms(&suggest_terms(&conn, &[], "rece", 0, 20).unwrap()), vec!["receipt"]);
    }

    #[test]
    fn accounts_scope_the_suggestions_and_none_named_is_every_account() {
        let (_t, conn) = term_fixture(&[("a", 1, "Invoice one", &[]), ("b", 2, "Invoice two", &[])]);
        let a_only = suggest_terms(&conn, &["a".into()], "invoice", 0, 20).unwrap();
        assert_eq!(a_only, vec![TermSuggestion { term: "invoice".into(), count: 1 }]);
        let everyone = suggest_terms(&conn, &[], "invoice", 0, 20).unwrap();
        assert_eq!(everyone, vec![TermSuggestion { term: "invoice".into(), count: 2 }]);
    }

    #[test]
    fn offset_pages_the_same_total_order_with_no_gaps_or_repeats() {
        let rows: Vec<(&str, u32, &str, &[&str])> =
            vec![("a", 1, "Ink one", &[]), ("a", 2, "India two", &[]), ("a", 3, "Insect three", &[])];
        let (_t, conn) = term_fixture(&rows);
        let full = suggest_terms(&conn, &[], "in", 0, 20).unwrap();
        assert_eq!(terms(&full), vec!["india", "ink", "insect"], "count ties break alphabetically");
        let page1 = suggest_terms(&conn, &[], "in", 0, 2).unwrap();
        let page2 = suggest_terms(&conn, &[], "in", 2, 2).unwrap();
        assert_eq!([page1, page2].concat(), full, "two pages must reassemble the full list with no gap or repeat");
    }

    #[test]
    fn non_ascii_prefixes_match_a_lowercased_subject_and_a_filename() {
        let (_t, conn) = term_fixture(&[
            ("a", 1, "Žinutė dėl sąskaitos", &[]),
            ("a", 2, "no match here", &["Sąskaita.pdf"]),
        ]);
        assert_eq!(terms(&suggest_terms(&conn, &[], "sąs", 0, 20).unwrap()), vec!["sąskaita", "sąskaitos"]);
    }

    #[test]
    fn a_prefix_under_two_chars_suggests_nothing() {
        let (_t, conn) = term_fixture(&[("a", 1, "Invoice", &[])]);
        assert!(suggest_terms(&conn, &[], "i", 0, 20).unwrap().is_empty());
        assert!(suggest_terms(&conn, &[], " ", 0, 20).unwrap().is_empty());
    }

    #[test]
    fn a_filename_in_capitals_still_matches_a_lowercase_prefix() {
        let (_t, conn) = term_fixture(&[("a", 1, "no match here", &["RECEIPT-4471.PDF", "photo.png"])]);
        assert_eq!(terms(&suggest_terms(&conn, &[], "rece", 0, 20).unwrap()), vec!["receipt"]);
    }

    /// Messages for the search bar's typeahead: `(account, sender address, sender name, subject)`.
    fn mixed_fixture(rows: &[(&str, &str, &str, &str)]) -> (tempfile::TempDir, rusqlite::Connection) {
        let (tmp, conn) = coverage_fixture();
        for (i, (account, address, name, subject)) in rows.iter().enumerate() {
            let uid = i as u32 + 1;
            let row = serde_json::json!({ "from": { "address": address, "name": name } }).to_string();
            conn.execute(
                "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, date_utc, from_addr_lc, from_name_lc, subject_lc, row_json)
                 VALUES (?1, 'INBOX', ?2, ?3, 1, 1, 1, ?4, ?5, ?6, ?7)",
                rusqlite::params![account, uid, format!("{uid}{INFO_PREFIX}.eml"), address.to_lowercase(), name.to_lowercase(), subject.to_lowercase(), row],
            )
            .unwrap();
        }
        (tmp, conn)
    }

    fn sender(address: &str, name: &str, count: u64) -> SearchSuggestion {
        SearchSuggestion::Sender { address: address.into(), name: name.into(), count }
    }

    fn term(term: &str, count: u64) -> SearchSuggestion {
        SearchSuggestion::Term { term: term.into(), count }
    }

    #[test]
    fn the_search_bar_is_offered_senders_first_then_subject_words_by_how_much_mail_carries_them() {
        let (_t, conn) = mixed_fixture(&[
            ("a", "invoices@acme.test", "Acme Billing", "Invoice 12"),
            ("a", "ann@acme.test", "Ann", "Invoice 13"),
            ("a", "ann@acme.test", "Ann", "Invitation to lunch"),
        ]);
        assert_eq!(
            suggest_search(&conn, &[], &[], "inv", 10).unwrap(),
            vec![sender("invoices@acme.test", "Acme Billing", 1), term("invoice", 2), term("invitation", 1)]
        );
    }

    #[test]
    fn the_limit_is_the_whole_list_shared_between_senders_and_words() {
        let letters: Vec<char> = ('a'..='l').collect();
        let addresses: Vec<String> = letters.iter().map(|c| format!("an{c}@x.test")).collect();
        let subjects: Vec<String> = letters.iter().map(|c| format!("an{c}{c}")).collect();
        let rows: Vec<(&str, &str, &str, &str)> =
            addresses.iter().zip(&subjects).map(|(a, s)| ("a", a.as_str(), "", s.as_str())).collect();
        let (_t, conn) = mixed_fixture(&rows);
        let found = suggest_search(&conn, &[], &[], "an", 10).unwrap();
        let senders = found.iter().filter(|s| matches!(s, SearchSuggestion::Sender { .. })).count();
        assert_eq!((found.len(), senders), (10, 5), "both kinds overflow: half each");
    }

    #[test]
    fn one_kind_fills_what_the_other_cannot() {
        let letters: Vec<char> = ('a'..='l').collect();
        let subjects: Vec<String> = letters.iter().map(|c| format!("an{c}{c}")).collect();
        let mut rows: Vec<(&str, &str, &str, &str)> = subjects.iter().map(|s| ("a", "zed@x.test", "", s.as_str())).collect();
        rows.push(("a", "anna@x.test", "", "hello"));
        let (_t, conn) = mixed_fixture(&rows);
        let found = suggest_search(&conn, &[], &[], "an", 10).unwrap();
        assert_eq!(found.len(), 10);
        assert_eq!(found[0], sender("anna@x.test", "", 1));
        assert!(found[1..].iter().all(|s| matches!(s, SearchSuggestion::Term { .. })));
    }

    #[test]
    fn a_suggestion_is_offered_once_and_only_from_the_accounts_asked_for() {
        let (_t, conn) = mixed_fixture(&[
            ("a", "ann@acme.test", "Ann", "Annual report"),
            ("b", "ann@acme.test", "Ann", "Annual report"),
            ("b", "anton@b.test", "Anton", "Anniversary"),
        ]);
        assert_eq!(suggest_search(&conn, &[], &[], "ann", 10).unwrap(), vec![sender("ann@acme.test", "Ann", 2), term("annual", 2), term("anniversary", 1)]);
        assert_eq!(suggest_search(&conn, &["a".into()], &[], "ann", 10).unwrap(), vec![sender("ann@acme.test", "Ann", 1), term("annual", 1)]);
    }

    fn body(conn: &rusqlite::Connection, uid: u32, text: &str) {
        let id: i64 = conn.query_row("SELECT id FROM messages WHERE uid = ?1", [uid], |r| r.get(0)).unwrap();
        conn.execute("UPDATE messages SET snippet = ?1 WHERE id = ?2", rusqlite::params![text, id]).unwrap();
        conn.execute("INSERT INTO msg_fts(rowid, subject, addrs, body, attach) VALUES (?1, '', '', ?2, '')", rusqlite::params![id, text]).unwrap();
    }

    #[test]
    fn the_search_bar_is_offered_words_from_the_message_text() {
        let (_t, conn) = mixed_fixture(&[("a", "zed@x.test", "", "Hello"), ("a", "zed@x.test", "", "Itinerary"), ("b", "zed@x.test", "", "Hi")]);
        body(&conn, 1, "Your Itinerary for Copenhagen, see you there");
        body(&conn, 3, "Copenhagen again");
        assert_eq!(suggest_search(&conn, &["a".into()], &[], "copen", 10).unwrap(), vec![term("copenhagen", 1)], "only the accounts asked for");
        assert_eq!(suggest_search(&conn, &[], &[], "itin", 10).unwrap(), vec![term("itinerary", 2)], "subject and text rank together");
        assert!(suggest_search(&conn, &[], &[], "penhagen", 10).unwrap().is_empty(), "a word is matched from its start");
        assert!(suggest_terms(&conn, &[], "copen", 0, 10).unwrap().is_empty(), "a view's list stays subjects and file names");
    }

    #[test]
    fn nothing_typed_or_no_room_suggests_nothing() {
        let (_t, conn) = mixed_fixture(&[("a", "ann@acme.test", "Ann", "Annual report")]);
        assert!(suggest_search(&conn, &[], &[], "  ", 10).unwrap().is_empty());
        assert!(suggest_search(&conn, &[], &[], "ann", 0).unwrap().is_empty());
    }

    #[test]
    fn a_suggestion_says_what_kind_it_is() {
        assert_eq!(
            serde_json::to_value(sender("ann@acme.test", "Ann", 2)).unwrap(),
            serde_json::json!({ "kind": "sender", "address": "ann@acme.test", "name": "Ann", "count": 2 })
        );
        assert_eq!(serde_json::to_value(term("annual", 1)).unwrap(), serde_json::json!({ "kind": "term", "term": "annual", "count": 1 }));
    }

    /// Inserts one `messages` row shaped like Notes to Self needs it: a
    /// `subject` in `row_json` (only `subject_lc` is otherwise indexed), and
    /// `to_lc` exactly as `commit_batch` writes it (`\n`-joined lowercase
    /// "Name <addr>" lines, To+Cc+Bcc merged).
    #[allow(clippy::too_many_arguments)]
    fn note_row(
        conn: &rusqlite::Connection,
        account: &str,
        vault_dir: &str,
        uid: u32,
        message_id: Option<&str>,
        from_addr_lc: &str,
        to_lc: &str,
        subject: &str,
        date_utc: i64,
    ) -> i64 {
        let row_json = serde_json::json!({ "subject": subject }).to_string();
        conn.execute(
            "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, message_id, date_utc, from_addr_lc, subject_lc, row_json, to_lc, snippet)
             VALUES (?1, ?2, ?3, ?4, 1, 1, ?5, ?6, ?7, ?8, ?9, ?10, 'a snippet')",
            rusqlite::params![
                account, vault_dir, uid, format!("{uid}{INFO_PREFIX}.eml"), message_id, date_utc,
                from_addr_lc, subject.to_lowercase(), row_json, to_lc,
            ],
        ).unwrap();
        conn.last_insert_rowid()
    }

    #[test]
    fn notes_candidates_filters_by_sender_and_requires_recipients() {
        let (_tmp, conn) = coverage_fixture();
        note_row(&conn, "a", "INBOX", 1, Some("<n1@x.test>"), "me@x.test", "me@x.test", "Note one", 100);
        note_row(&conn, "a", "Sent", 2, None, "stranger@other.test", "me@x.test", "Not mine", 200);
        note_row(&conn, "a", "Drafts", 3, None, "me@x.test", "", "No recipients yet", 300);
        let own: std::collections::HashSet<String> = ["me@x.test".to_string()].into_iter().collect();
        let found = notes_to_self_candidates(&conn, &own).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].uid, 1);
        assert_eq!(found[0].account_id, "a");
        assert_eq!(found[0].message_id.as_deref(), Some("<n1@x.test>"));
        assert_eq!(found[0].subject, "Note one", "original case comes from row_json, not subject_lc");
        assert_eq!(found[0].to_lc, "me@x.test");
        assert_eq!(found[0].snippet.as_deref(), Some("a snippet"));
        assert_eq!(found[0].filename, format!("1{INFO_PREFIX}.eml"));
    }

    #[test]
    fn notes_candidates_are_unified_across_accounts_newest_first() {
        let (_tmp, conn) = coverage_fixture();
        note_row(&conn, "a", "INBOX", 1, None, "me@x.test", "me@x.test", "Older", 100);
        note_row(&conn, "b", "INBOX", 1, None, "me@x.test", "me@x.test", "Newer", 200);
        let own: std::collections::HashSet<String> = ["me@x.test".to_string()].into_iter().collect();
        let found = notes_to_self_candidates(&conn, &own).unwrap();
        let accounts: Vec<&str> = found.iter().map(|c| c.account_id.as_str()).collect();
        assert_eq!(accounts, vec!["b", "a"]);
    }

    #[test]
    fn notes_candidates_carry_their_attachments_in_part_order() {
        let (_tmp, conn) = coverage_fixture();
        let row_id = note_row(&conn, "a", "INBOX", 1, None, "me@x.test", "me@x.test", "With files", 100);
        conn.execute(
            "INSERT INTO attachments (message_row, part_index, filename, mime, size, state) VALUES (?1, 1, 'b.png', 'image/png', 1, 'done')",
            [row_id],
        ).unwrap();
        conn.execute(
            "INSERT INTO attachments (message_row, part_index, filename, mime, size, state) VALUES (?1, 0, 'a.pdf', 'application/pdf', 1, 'done')",
            [row_id],
        ).unwrap();
        let own: std::collections::HashSet<String> = ["me@x.test".to_string()].into_iter().collect();
        let found = notes_to_self_candidates(&conn, &own).unwrap();
        assert_eq!(
            found[0].attachments,
            vec![
                NoteAttachment { filename: "a.pdf".into(), mime: "application/pdf".into(), part_index: 0 },
                NoteAttachment { filename: "b.png".into(), mime: "image/png".into(), part_index: 1 },
            ]
        );
    }

    #[test]
    fn an_empty_identity_set_short_circuits_to_no_candidates() {
        let (_tmp, conn) = coverage_fixture();
        note_row(&conn, "a", "INBOX", 1, None, "me@x.test", "me@x.test", "Note", 100);
        assert!(notes_to_self_candidates(&conn, &std::collections::HashSet::new()).unwrap().is_empty());
    }

    fn dated_row(conn: &rusqlite::Connection, account: &str, dir: &str, uid: u32, date_utc: i64) {
        conn.execute(
            "INSERT INTO messages (account_id, vault_dir, uid, filename, size, mtime_ns, date_utc) VALUES (?1, ?2, ?3, ?4, 1, 1, ?5)",
            rusqlite::params![account, dir, uid, format!("{uid}.eml"), date_utc],
        )
        .unwrap();
    }

    #[test]
    fn newest_per_mailbox_groups_by_mailbox() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = db::open(tmp.path()).unwrap();
        dated_row(&conn, "a", "INBOX", 1, 100);
        dated_row(&conn, "a", "INBOX", 2, 300);
        dated_row(&conn, "a", "Sent", 1, 200);
        dated_row(&conn, "b", "INBOX", 1, 999);
        let dirs = ["INBOX".to_string(), "Sent".to_string(), "Empty".to_string()];
        let mut got = newest_for_mailboxes(&conn, "a", &dirs).unwrap();
        got.sort();
        // date_utc is seconds; the answer is milliseconds, and a folder with no rows is left out.
        assert_eq!(got, vec![("INBOX".to_string(), 300_000), ("Sent".to_string(), 200_000)]);
        assert!(newest_for_mailboxes(&conn, "a", &[]).unwrap().is_empty());
    }
}
