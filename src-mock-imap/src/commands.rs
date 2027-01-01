//! Command parsing and dispatch.
//!
//! Only the commands MailVault actually sends are implemented — the surface was
//! taken from a grep of `src-core`, `src-daemon` and `src-tauri`, not from RFC 3501.
//! An unimplemented command returns BAD, which is what we want: it makes new
//! client behavior visible instead of silently passing.

use crate::encode::{self, quoted, FetchItem};
use crate::scenario::Action;
use crate::state::{Mailbox, Message, ServerState};

pub struct Response {
    pub untagged: Vec<Vec<u8>>,
    /// ("OK" | "NO" | "BAD" | "BYE", human text)
    pub tagged: (String, String),
    pub close_after: bool,
}

impl Response {
    pub fn ok(text: &str) -> Self {
        Response { untagged: vec![], tagged: ("OK".into(), text.into()), close_after: false }
    }
    pub fn no(text: &str) -> Self {
        Response { untagged: vec![], tagged: ("NO".into(), text.into()), close_after: false }
    }
    pub fn bad(text: &str) -> Self {
        Response { untagged: vec![], tagged: ("BAD".into(), text.into()), close_after: false }
    }
    pub fn line(mut self, s: impl Into<String>) -> Self {
        self.untagged.push(s.into().into_bytes());
        self
    }
    pub fn raw_line(mut self, b: Vec<u8>) -> Self {
        self.untagged.push(b);
        self
    }
}

/// Per-connection state that outlives a single command.
#[derive(Default)]
pub struct Session {
    pub authenticated: bool,
    pub selected: Option<String>,
    pub read_only: bool,
    /// `ENABLE QRESYNC` went through: from here on this connection reports
    /// removals as `VANISHED` (RFC 7162 §3.2.10), never as `EXPUNGE`.
    pub qresync: bool,
    /// The message count this connection was last told. IDLE reports what
    /// differs from it, so mail that came between SELECT and IDLE is announced.
    pub told_count: usize,
}

// ── argument scanning ───────────────────────────────────────────────────────

/// Pop the next astring (quoted-string or atom) off the front of `s`.
pub fn next_arg(s: &mut &str) -> Option<String> {
    let t = s.trim_start();
    if t.is_empty() {
        *s = t;
        return None;
    }
    if let Some(rest) = t.strip_prefix('"') {
        let mut out = String::new();
        let mut chars = rest.chars();
        while let Some(c) = chars.next() {
            match c {
                '\\' => out.push(chars.next().unwrap_or('\\')),
                '"' => break,
                _ => out.push(c),
            }
        }
        let consumed = t.len() - chars.as_str().len();
        *s = &t[consumed..];
        return Some(out);
    }
    let end = t.find(char::is_whitespace).unwrap_or(t.len());
    let (word, rest) = t.split_at(end);
    *s = rest;
    Some(word.to_string())
}

/// Pop a parenthesised group, returning its inner text.
fn next_group(s: &mut &str) -> Option<String> {
    let t = s.trim_start();
    if !t.starts_with('(') {
        return None;
    }
    let mut depth = 0usize;
    for (i, c) in t.char_indices() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    let inner = t[1..i].to_string();
                    *s = &t[i + 1..];
                    return Some(inner);
                }
            }
            _ => {}
        }
    }
    None
}

/// Expand a sequence-set (`1:5`, `3,7`, `2:*`) against the known UID space.
pub fn expand_set(set: &str, universe: &[u32]) -> Vec<u32> {
    let max = universe.iter().copied().max().unwrap_or(0);
    let mut out = Vec::new();
    for part in set.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        match part.split_once(':') {
            Some((a, b)) => {
                let lo = if a == "*" { max } else { a.parse().unwrap_or(0) };
                let hi = if b == "*" { max } else { b.parse().unwrap_or(0) };
                let (lo, hi) = if lo <= hi { (lo, hi) } else { (hi, lo) };
                out.extend(universe.iter().copied().filter(|u| *u >= lo && *u <= hi));
            }
            None => {
                if let Ok(n) = part.parse::<u32>() {
                    if universe.contains(&n) {
                        out.push(n);
                    }
                }
            }
        }
    }
    out.sort_unstable();
    out.dedup();
    out
}

// ── dispatch ────────────────────────────────────────────────────────────────

pub struct Command {
    pub tag: String,
    /// Uppercase command word, `UID ` prefix stripped ("FETCH", not "UID FETCH").
    pub name: String,
    pub is_uid: bool,
    pub args: String,
    /// Literal payload that followed the command line (APPEND).
    pub literal: Vec<u8>,
}

pub fn parse_command(line: &str) -> Option<Command> {
    let mut rest = line;
    let tag = next_arg(&mut rest)?;
    let mut name = next_arg(&mut rest)?.to_uppercase();
    let is_uid = name == "UID";
    if is_uid {
        name = next_arg(&mut rest)?.to_uppercase();
    }
    Some(Command {
        tag,
        name,
        is_uid,
        args: rest.trim().to_string(),
        literal: Vec::new(),
    })
}

pub fn dispatch(
    cmd: &Command,
    state: &mut ServerState,
    sess: &mut Session,
    faults: &[Action],
) -> Response {
    match cmd.name.as_str() {
        "CAPABILITY" => Response::ok("CAPABILITY completed")
            .line(format!("* CAPABILITY {}", state.capabilities.join(" "))),
        "NOOP" => Response::ok("NOOP completed"),
        "LOGOUT" => {
            let mut r = Response::ok("LOGOUT completed").line("* BYE MockIMAP signing off");
            r.close_after = true;
            r
        }
        "LOGIN" => do_login(cmd, state, sess),
        "AUTHENTICATE" => Response::bad("AUTHENTICATE handled inline"),
        _ if !sess.authenticated => Response::no("Not authenticated"),
        "LIST" | "LSUB" => do_list(cmd, state),
        "SELECT" | "EXAMINE" => do_select(cmd, state, sess, faults),
        "STATUS" => do_status(cmd, state),
        "CREATE" => do_create(cmd, state),
        "DELETE" => do_delete(cmd, state),
        "RENAME" => do_rename(cmd, state),
        "SUBSCRIBE" | "UNSUBSCRIBE" => Response::ok("completed"),
        // A server without QRESYNC is modelled as one without ENABLE at all:
        // the BAD every unknown command gets, as before the mock knew it.
        "ENABLE" if state.has_cap("QRESYNC") => {
            let asked = cmd.args.split_whitespace().any(|c| c.eq_ignore_ascii_case("QRESYNC"));
            sess.qresync |= asked;
            Response::ok("ENABLE completed").line(if asked { "* ENABLED QRESYNC" } else { "* ENABLED" })
        }
        "CLOSE" => {
            sess.selected = None;
            Response::ok("CLOSE completed")
        }
        "SEARCH" => do_search(cmd, state, sess, faults),
        "FETCH" => do_fetch(cmd, state, sess, faults),
        "STORE" => do_store(cmd, state, sess),
        // A strict server answers what it did not advertise with BAD, the way
        // one without the extension does; a lenient one (the default) runs it.
        "MOVE" if state.strict_caps && !state.has_cap("MOVE") => Response::bad("Unknown command MOVE"),
        "EXPUNGE" if state.strict_caps && cmd.is_uid && !state.has_cap("UIDPLUS") => {
            Response::bad("Unknown command UID EXPUNGE (UIDPLUS not advertised)")
        }
        "COPY" => do_copy(cmd, state, sess, false),
        "MOVE" => do_copy(cmd, state, sess, true),
        "EXPUNGE" => do_expunge(cmd, state, sess),
        "APPEND" => do_append(cmd, state),
        "COMPRESS" => Response::no("COMPRESS not supported by mock"),
        other => Response::bad(&format!("Unknown command {}", other)),
    }
}

fn do_login(cmd: &Command, state: &ServerState, sess: &mut Session) -> Response {
    let mut args = cmd.args.as_str();
    let user = next_arg(&mut args).unwrap_or_default();
    let pass = next_arg(&mut args).unwrap_or_default();
    match &state.expect_login {
        Some((u, p)) if *u != user || *p != pass => {
            Response::no("[AUTHENTICATIONFAILED] Invalid credentials")
        }
        _ => {
            sess.authenticated = true;
            Response::ok("LOGIN completed")
        }
    }
}

fn do_list(cmd: &Command, state: &ServerState) -> Response {
    // `LIST "" ""` is RFC 3501 root discovery: return only the hierarchy
    // delimiter, not the mailbox list. ImapFlow uses it to derive a namespace
    // prefix when NAMESPACE isn't advertised; dumping real mailboxes here makes
    // it adopt one of them as the prefix and corrupt every non-INBOX path.
    let mut args = cmd.args.as_str();
    let _reference = next_arg(&mut args);
    if next_arg(&mut args).is_some_and(|p| p.is_empty()) {
        return Response::ok("LIST completed").line(format!(
            "* LIST (\\Noselect) {} \"\"",
            quoted(&state.delimiter)
        ));
    }

    let mut r = Response::ok("LIST completed");
    for mb in &state.mailboxes {
        r = r.line(format!(
            "* LIST ({}) {} {}",
            mb.attrs.join(" "),
            quoted(&state.delimiter),
            quoted(&mb.name)
        ));
    }
    r
}

/// PERMANENTFLAGS this server advertises — and enforces in STORE.
/// The default is what a permissive server (Dovecot with keywords enabled)
/// announces; a scenario can shrink it to model one that keeps fewer.
fn permanent_flags(state: &ServerState) -> Vec<String> {
    state.permanent_flags.clone().unwrap_or_else(|| {
        ["\\Answered", "\\Flagged", "\\Deleted", "\\Seen", "\\Draft", "\\*"]
            .iter()
            .map(|s| s.to_string())
            .collect()
    })
}

fn do_select(cmd: &Command, state: &ServerState, sess: &mut Session, faults: &[Action]) -> Response {
    let mut args = cmd.args.as_str();
    let name = next_arg(&mut args).unwrap_or_default();
    let Some(mb) = state.find(&name) else {
        return Response::no("[NONEXISTENT] Mailbox does not exist");
    };
    if mb.attrs.iter().any(|a| a.eq_ignore_ascii_case("\\Noselect")) {
        return Response::no("[CANNOT] Mailbox is not selectable");
    }

    let uid_validity = if faults.contains(&Action::BumpUidValidity) {
        mb.uid_validity.wrapping_add(1000)
    } else {
        mb.uid_validity
    };
    let uid_next = faults
        .iter()
        .find_map(|f| match f {
            Action::LieUidNext(n) => Some(*n),
            _ => None,
        })
        .unwrap_or(mb.uid_next);

    // `(CONDSTORE)` or `(QRESYNC (uidvalidity modseq [known-uids]))`.
    let qresync = next_group(&mut args).and_then(|group| {
        let mut rest = group.as_str();
        let word = next_arg(&mut rest)?;
        word.eq_ignore_ascii_case("QRESYNC").then(|| next_group(&mut rest)).flatten()
    });
    if qresync.is_some() && !sess.qresync {
        // RFC 7162 §3.2.5: the parameter is an error until ENABLE QRESYNC.
        return Response::bad("QRESYNC parameter without ENABLE QRESYNC");
    }

    sess.selected = Some(mb.name.clone());
    sess.read_only = cmd.name == "EXAMINE";
    sess.told_count = mb.messages.len();

    let perm = permanent_flags(state);

    let mut r = Response::ok(if sess.read_only {
        "[READ-ONLY] EXAMINE completed"
    } else {
        "[READ-WRITE] SELECT completed"
    })
    .line("* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)")
    .line(format!("* OK [PERMANENTFLAGS ({})] Limited", perm.join(" ")))
    .line(format!("* {} EXISTS", mb.messages.len()))
    .line("* 0 RECENT")
    .line(format!("* OK [UIDVALIDITY {}] UIDs valid", uid_validity))
    .line(format!("* OK [UIDNEXT {}] Predicted next UID", uid_next));

    if state.has_cap("CONDSTORE") {
        r = r.line(format!(
            "* OK [HIGHESTMODSEQ {}] Highest modseq",
            mb.highest_modseq
        ));
    }

    // Known state from the client: what vanished and what changed since its
    // modseq. A UIDVALIDITY that no longer matches gets neither (§3.2.5.1),
    // the client has to start over.
    if let Some(params) = qresync {
        let mut params = params.split_whitespace();
        let known_validity: Option<u32> = params.next().and_then(|v| v.parse().ok());
        let since: u64 = params.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        let known_uids = params.next();
        if known_validity == Some(uid_validity) {
            let mut gone: Vec<u32> = mb
                .expunged
                .iter()
                .filter(|(_, at)| *at > since)
                .map(|(uid, _)| *uid)
                .collect();
            if let Some(set) = known_uids {
                let universe = gone.clone();
                gone = expand_set(set, &universe);
            }
            gone.sort_unstable();
            gone.dedup();
            if !gone.is_empty() {
                r = r.line(format!("* VANISHED (EARLIER) {}", uid_list(&gone)));
            }
            for msg in mb.messages.iter().filter(|m| m.modseq > since) {
                r = r.line(format!(
                    "* {} FETCH (UID {} FLAGS ({}) MODSEQ ({}))",
                    mb.seq_of(msg.uid).unwrap_or(0),
                    msg.uid,
                    msg.flags.join(" "),
                    msg.modseq
                ));
            }
        }
    }
    r
}

fn uid_list(uids: &[u32]) -> String {
    uids.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",")
}

/// How the untagged removals of an EXPUNGE or MOVE read on this connection:
/// `VANISHED <uids>` once QRESYNC is enabled, an `EXPUNGE` per message
/// otherwise, in descending sequence order since each one shifts the rest.
fn removal_lines(sess: &Session, mb: &Mailbox, uids: &[u32]) -> Vec<String> {
    if sess.qresync {
        return if uids.is_empty() { vec![] } else { vec![format!("* VANISHED {}", uid_list(uids))] };
    }
    let mut seqs: Vec<u32> = uids.iter().filter_map(|u| mb.seq_of(*u)).collect();
    seqs.sort_unstable_by(|a, b| b.cmp(a));
    seqs.into_iter().map(|seq| format!("* {} EXPUNGE", seq)).collect()
}

fn do_status(cmd: &Command, state: &ServerState) -> Response {
    let mut args = cmd.args.as_str();
    let name = next_arg(&mut args).unwrap_or_default();
    let items = next_group(&mut args).unwrap_or_default();
    let Some(mb) = state.find(&name) else {
        return Response::no("[NONEXISTENT] Mailbox does not exist");
    };

    let values: Vec<String> = items
        .split_whitespace()
        .map(|item| {
            let v = match item.to_uppercase().as_str() {
                "MESSAGES" => mb.messages.len() as u64,
                "UIDNEXT" => mb.uid_next as u64,
                "UIDVALIDITY" => mb.uid_validity as u64,
                "UNSEEN" => mb.unseen() as u64,
                "RECENT" => 0,
                "HIGHESTMODSEQ" => mb.highest_modseq,
                _ => 0,
            };
            format!("{} {}", item.to_uppercase(), v)
        })
        .collect();

    Response::ok("STATUS completed").line(format!(
        "* STATUS {} ({})",
        quoted(&mb.name),
        values.join(" ")
    ))
}

fn do_create(cmd: &Command, state: &mut ServerState) -> Response {
    let mut args = cmd.args.as_str();
    let name = next_arg(&mut args).unwrap_or_default();
    if state.find(&name).is_some() {
        return Response::no("[ALREADYEXISTS] Mailbox already exists");
    }
    // Dovecot's own wording for a root-level name outside the namespace.
    if let Some(prefix) = &state.personal_namespace {
        let upper = name.to_uppercase();
        if upper != "INBOX" && !upper.starts_with(&prefix.to_uppercase()) {
            return Response::no("[CANNOT] create failure: NAME NOT ALLOWED");
        }
    }
    state.mailboxes.push(Mailbox::new(&name));
    Response::ok("CREATE completed")
}

/// RENAME carries the inferiors with it (RFC 3501 §6.3.5) — `Projects/Alpha`
/// becomes `Work/Alpha` when `Projects` becomes `Work`. A client that renamed
/// only the named folder would leave the children stranded under a name that
/// no longer exists, so the mock has to move them too.
fn do_rename(cmd: &Command, state: &mut ServerState) -> Response {
    let mut args = cmd.args.as_str();
    let from = next_arg(&mut args).unwrap_or_default();
    let to = next_arg(&mut args).unwrap_or_default();
    if state.find(&from).is_none() {
        return Response::no("[NONEXISTENT] Mailbox does not exist");
    }
    if state.find(&to).is_some() {
        return Response::no("[ALREADYEXISTS] Mailbox already exists");
    }
    let delim = state.delimiter.clone();
    let prefix = format!("{}{}", from, delim);
    for mb in state.mailboxes.iter_mut() {
        if mb.name.eq_ignore_ascii_case(&from) {
            mb.name = to.clone();
        } else if mb.name.starts_with(&prefix) {
            mb.name = format!("{}{}{}", to, delim, &mb.name[prefix.len()..]);
        }
    }
    Response::ok("RENAME completed")
}

fn do_delete(cmd: &Command, state: &mut ServerState) -> Response {
    let mut args = cmd.args.as_str();
    let name = next_arg(&mut args).unwrap_or_default();
    // A folder that still has inferiors cannot go first: Dovecot and Gmail
    // both answer [HASCHILDREN]. A `\Noselect` name is only a placeholder in
    // the hierarchy, so it goes without a fight. This is what makes a client
    // that deletes a tree in the wrong order fail here instead of in the wild.
    let noselect = state
        .find(&name)
        .is_some_and(|m| m.attrs.iter().any(|a| a.eq_ignore_ascii_case("\\Noselect")));
    let prefix = format!("{}{}", name, state.delimiter);
    if !noselect && state.mailboxes.iter().any(|m| m.name.starts_with(&prefix)) {
        return Response::no("[HASCHILDREN] Mailbox has inferior hierarchical names");
    }
    let before = state.mailboxes.len();
    state.mailboxes.retain(|m| !m.name.eq_ignore_ascii_case(&name));
    if state.mailboxes.len() == before {
        return Response::no("[NONEXISTENT] Mailbox does not exist");
    }
    Response::ok("DELETE completed")
}

fn selected<'a>(state: &'a ServerState, sess: &Session) -> Option<&'a Mailbox> {
    sess.selected.as_ref().and_then(|n| state.find(n))
}

fn selected_mut<'a>(state: &'a mut ServerState, sess: &Session) -> Option<&'a mut Mailbox> {
    let name = sess.selected.clone()?;
    state.find_mut(&name)
}

/// The Subject of the one message whose whole body this command reads, for a fault aimed at the
/// message and not at its uid (`Trigger::OnCommandWith`). The Subject alone: a needle such as
/// "MESSAGE-ID" names a kind of FETCH and must not find it in a header.
pub(crate) fn fetched_subject(cmd: &Command, state: &ServerState, sess: &Session) -> Option<String> {
    if cmd.name != "FETCH" || !cmd.args.to_uppercase().contains("BODY.PEEK[]") {
        return None;
    }
    let id: u32 = cmd.args.split_whitespace().next()?.parse().ok()?;
    let mb = selected(state, sess)?;
    let msg = if cmd.is_uid { mb.by_uid(id) } else { mb.messages.get((id as usize).checked_sub(1)?) }?;
    use mailparse::MailHeaderMap;
    mailparse::parse_headers(&msg.raw).ok()?.0.get_first_value("Subject")
}

// ── SEARCH ──────────────────────────────────────────────────────────────────

fn header_value(raw: &[u8], name: &str) -> Option<String> {
    let parsed = mailparse::parse_mail(raw).ok()?;
    use mailparse::MailHeaderMap;
    parsed.headers.get_first_value(name)
}

/// What a search key may need to know beyond the one message it looks at.
struct SearchCtx {
    max_uid: u32,
    count: u32,
    /// A strict server refuses X-GM-* keys it did not advertise.
    strict_no_gmail_ext: bool,
}

fn matches_criteria(msg: &Message, seq: u32, ctx: &SearchCtx, criteria: &str) -> Result<bool, String> {
    let rest = criteria.trim();
    if rest.is_empty() || rest.eq_ignore_ascii_case("ALL") {
        return Ok(true);
    }
    let text = String::from_utf8_lossy(&msg.raw).to_lowercase();

    // All criteria are ANDed, matching how the client builds them. Every key is
    // read even after one fails, so a malformed key is BAD whatever precedes it.
    let mut s = rest;
    let mut all = true;
    while let Some(key) = next_key(&mut s) {
        all &= matches_one(msg, seq, ctx, &text, &key, &mut s)?;
    }
    Ok(all)
}

/// Is `value` in the sequence-set `set` (`1:5`, `3,7`, `2:*`)? `*` is `max`.
/// A malformed set is an error, not "no match".
fn set_contains(set: &str, value: u32, max: u32) -> Result<bool, String> {
    let num = |t: &str| -> Result<u32, String> {
        if t == "*" {
            Ok(max)
        } else {
            t.parse::<u32>().map_err(|_| format!("Invalid sequence set {}", set))
        }
    };
    let mut hit = false;
    for part in set.split(',') {
        let (lo, hi) = match part.split_once(':') {
            Some((a, b)) => (num(a)?, num(b)?),
            None => {
                let n = num(part)?;
                (n, n)
            }
        };
        let (lo, hi) = if lo <= hi { (lo, hi) } else { (hi, lo) };
        hit |= value >= lo && value <= hi;
    }
    Ok(hit)
}

/// The next search key: a word, or a whole `(key key)` group with its brackets.
fn next_key(s: &mut &str) -> Option<String> {
    match next_group(s) {
        Some(inner) => Some(format!("({inner})")),
        None => next_arg(s),
    }
}

/// One search key and the arguments it takes off the front of `s`.
fn matches_one(msg: &Message, seq: u32, ctx: &SearchCtx, text: &str, key: &str, s: &mut &str) -> Result<bool, String> {
    if let Some(group) = key.strip_prefix('(').and_then(|k| k.strip_suffix(')')) {
        return matches_criteria(msg, seq, ctx, group);
    }
    Ok(match key.to_uppercase().as_str() {
        "ALL" => true,
        // `NOT <key>` negates the one key after it (RFC 3501 §6.4.4).
        "NOT" => {
            let Some(inner) = next_key(s) else { return Err("NOT needs a search key".into()) };
            !matches_one(msg, seq, ctx, text, &inner, s)?
        }
        // `OR <key1> <key2>`: either key (RFC 3501 §6.4.4). Both are read, so
        // their arguments are consumed whichever matches.
        "OR" => {
            let Some(left) = next_key(s) else { return Err("OR needs two search keys".into()) };
            let a = matches_one(msg, seq, ctx, text, &left, s)?;
            let Some(right) = next_key(s) else { return Err("OR needs two search keys".into()) };
            let b = matches_one(msg, seq, ctx, text, &right, s)?;
            a || b
        }
        // Clients prepend `CHARSET <name>` for non-ASCII values; matching is
        // byte-oriented here, so consume and ignore it rather than silently
        // matching nothing.
        "CHARSET" => {
            next_arg(s);
            true
        }
        "UNSEEN" => !msg.has_flag("\\Seen"),
        "SEEN" => msg.has_flag("\\Seen"),
        "FLAGGED" => msg.has_flag("\\Flagged"),
        // `UID <set>`: the message's uid is in the set (RFC 3501 §6.4.4).
        "UID" => {
            let set = next_arg(s).unwrap_or_default();
            set_contains(&set, msg.uid, ctx.max_uid)?
        }
        // Gmail's X-GM-MSGID search key: every copy of one message.
        "X-GM-MSGID" => {
            if ctx.strict_no_gmail_ext {
                return Err("X-GM-MSGID needs X-GM-EXT-1".into());
            }
            let n: u64 = next_arg(s)
                .and_then(|v| v.parse().ok())
                .ok_or_else(|| "X-GM-MSGID needs a number".to_string())?;
            msg.gm_msgid == Some(n)
        }
        "HEADER" => {
            let name = next_arg(s).unwrap_or_default();
            let want = next_arg(s).unwrap_or_default();
            header_value(&msg.raw, &name)
                .map(|v| v.to_lowercase().contains(&want.to_lowercase()))
                .unwrap_or(false)
        }
        "TEXT" => {
            let want = next_arg(s).unwrap_or_default();
            text.contains(&want.to_lowercase())
        }
        "FROM" | "TO" | "CC" | "SUBJECT" => {
            let want = next_arg(s).unwrap_or_default();
            header_value(&msg.raw, key)
                .map(|v| v.to_lowercase().contains(&want.to_lowercase()))
                .unwrap_or(false)
        }
        "SINCE" | "BEFORE" => {
            let when = next_arg(s).unwrap_or_default();
            // A date the server cannot read is BAD, not "matches everything".
            let bound = chrono::NaiveDate::parse_from_str(&when, "%d-%b-%Y")
                .map_err(|_| format!("Invalid {} date {}", key.to_uppercase(), when))?;
            match chrono::NaiveDate::parse_from_str(
                msg.internal_date.split(' ').next().unwrap_or(""),
                "%d-%b-%Y",
            ) {
                Ok(actual) => {
                    if key.eq_ignore_ascii_case("SINCE") {
                        actual >= bound
                    } else {
                        actual < bound
                    }
                }
                Err(_) => true,
            }
        }
        // A bare sequence set (`1:5`, `2,4`, `3:*`) matches by sequence number.
        k if !k.is_empty() && k.chars().all(|c| c.is_ascii_digit() || matches!(c, ',' | ':' | '*')) => {
            set_contains(k, seq, ctx.count)?
        }
        // Unknown key: do not silently pass — a test relying on it should fail loudly.
        _ => false,
    })
}

fn do_search(cmd: &Command, state: &ServerState, sess: &Session, faults: &[Action]) -> Response {
    let Some(mb) = selected(state, sess) else {
        return Response::bad("No mailbox selected");
    };

    let ctx = SearchCtx {
        max_uid: mb.messages.iter().map(|m| m.uid).max().unwrap_or(0),
        count: mb.messages.len() as u32,
        strict_no_gmail_ext: state.strict_caps && !state.has_cap("X-GM-EXT-1"),
    };
    // Read the criteria once against a blank message: a malformed key is BAD
    // even when the mailbox is empty and no real message would ever reach it.
    if let Err(e) = matches_criteria(&Message::default(), 0, &ctx, &cmd.args) {
        return Response::bad(&e);
    }

    let mut hits: Vec<u32> = Vec::new();
    for (i, m) in mb.messages.iter().enumerate() {
        let seq = i as u32 + 1;
        match matches_criteria(m, seq, &ctx, &cmd.args) {
            Ok(true) => hits.push(if cmd.is_uid { m.uid } else { seq }),
            Ok(false) => {}
            Err(e) => return Response::bad(&e),
        }
    }
    if let Some(Action::PartialSearchResult(frac)) = faults
        .iter()
        .find(|f| matches!(f, Action::PartialSearchResult(_)))
    {
        let keep = ((hits.len() as f32) * frac).floor().max(0.0) as usize;
        hits.truncate(keep);
    }

    let joined = hits
        .iter()
        .map(|u| u.to_string())
        .collect::<Vec<_>>()
        .join(" ");
    Response::ok("SEARCH completed").line(format!("* SEARCH {}", joined).trim_end().to_string())
}

// ── FETCH ───────────────────────────────────────────────────────────────────

fn do_fetch(cmd: &Command, state: &ServerState, sess: &Session, faults: &[Action]) -> Response {
    let Some(mb) = selected(state, sess) else {
        return Response::bad("No mailbox selected");
    };

    let mut args = cmd.args.as_str();
    let set = next_arg(&mut args).unwrap_or_default();
    let spec_and_mods = args.trim().to_string();

    // Split off a trailing modifier group, e.g. "(UID FLAGS) (CHANGEDSINCE 42)".
    let (spec, changed_since) = split_changedsince(&spec_and_mods);
    let (mut items, unknown) = encode::parse_fetch_spec_checked(&spec);
    if state.strict_caps {
        if let Some(bad) = unknown.first() {
            return Response::bad(&format!("Invalid fetch attribute {}", bad));
        }
        let gm = items.iter().any(|i| matches!(i, FetchItem::GmMsgId | FetchItem::GmLabels));
        if gm && !state.has_cap("X-GM-EXT-1") {
            return Response::bad("Invalid fetch attribute X-GM-* (X-GM-EXT-1 not advertised)");
        }
    }
    let want_labels = items.contains(&FetchItem::GmLabels);
    if changed_since.is_some() && !items.contains(&FetchItem::ModSeq) {
        items.push(FetchItem::ModSeq);
    }

    let universe: Vec<u32> = if cmd.is_uid {
        mb.messages.iter().map(|m| m.uid).collect()
    } else {
        (1..=mb.messages.len() as u32).collect()
    };
    let targets = expand_set(&set, &universe);

    // Server-side truncation also hits `UID FETCH 1:* (UID)`, which is how the
    // client enumerates UIDs — and a short list there is what prunes the cache.
    let targets = match faults
        .iter()
        .find(|f| matches!(f, Action::PartialSearchResult(_)))
    {
        Some(Action::PartialSearchResult(frac)) => {
            let keep = ((targets.len() as f32) * frac).floor().max(0.0) as usize;
            targets.into_iter().take(keep).collect()
        }
        _ => targets,
    };

    let mut r = Response::ok("FETCH completed");
    for id in targets {
        let msg = if cmd.is_uid {
            mb.by_uid(id)
        } else {
            mb.messages.get(id as usize - 1)
        };
        let Some(msg) = msg else { continue };

        if let Some(since) = changed_since {
            if msg.modseq <= since {
                continue;
            }
        }

        let seq = mb.seq_of(msg.uid).unwrap_or(0);
        let labels = match (want_labels, msg.gm_msgid) {
            (true, Some(g)) => state.gmail_labels(g),
            _ => Vec::new(),
        };
        let data = encode::render_items_with_labels(msg, &items, cmd.is_uid, &labels);
        let mut line = format!("* {} FETCH (", seq).into_bytes();
        line.extend_from_slice(&data);
        line.push(b')');
        r = r.raw_line(line);
    }

    // OmitExpunged is a no-op on the wire by design: a CONDSTORE-aware client
    // that trusts CHANGEDSINCE alone will never learn about vanished UIDs.
    // The fault exists so a test can assert we do NOT rely on that.
    let _ = faults.contains(&Action::OmitExpunged);
    r
}

fn split_changedsince(spec: &str) -> (String, Option<u64>) {
    let upper = spec.to_uppercase();
    let Some(pos) = upper.find("(CHANGEDSINCE") else {
        return (spec.to_string(), None);
    };
    let head = spec[..pos].trim().to_string();
    let tail = &spec[pos..];
    let n = tail
        .trim_start_matches(|c: char| !c.is_ascii_digit())
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse()
        .ok();
    (head, n)
}

// ── STORE / COPY / MOVE / EXPUNGE / APPEND ──────────────────────────────────

fn do_store(cmd: &Command, state: &mut ServerState, sess: &Session) -> Response {
    let mut args = cmd.args.as_str();
    let set = next_arg(&mut args).unwrap_or_default();
    let op = next_arg(&mut args).unwrap_or_default().to_uppercase();
    if op.trim_start_matches(['+', '-']).starts_with("X-GM-LABELS") {
        return store_labels(cmd, state, sess, &set, &op, args);
    }
    let flags_raw = next_group(&mut args).unwrap_or_else(|| args.trim().to_string());
    let mut flags: Vec<String> = flags_raw.split_whitespace().map(|s| s.to_string()).collect();
    let silent = op.ends_with(".SILENT");

    // A real server silently drops a flag its PERMANENTFLAGS does not cover
    // (`\*` covers keywords only). Without this the mock would accept anything
    // and a test asserting the client's gate would pass for the wrong reason.
    if state.permanent_flags.is_some() {
        let permitted = permanent_flags(state);
        let any_keyword = permitted.iter().any(|p| p == "\\*");
        flags.retain(|f| {
            permitted.iter().any(|p| p.eq_ignore_ascii_case(f))
                || (any_keyword && !f.starts_with('\\'))
        });
    }

    let Some(mb) = selected_mut(state, sess) else {
        return Response::bad("No mailbox selected");
    };
    let universe: Vec<u32> = if cmd.is_uid {
        mb.messages.iter().map(|m| m.uid).collect()
    } else {
        (1..=mb.messages.len() as u32).collect()
    };
    let targets = expand_set(&set, &universe);
    let next_modseq = mb.highest_modseq + 1;
    mb.highest_modseq = next_modseq;

    let mut touched: Vec<u32> = Vec::new();
    for id in targets {
        let uid = if cmd.is_uid {
            id
        } else {
            match mb.messages.get(id as usize - 1) {
                Some(m) => m.uid,
                None => continue,
            }
        };
        let Some(msg) = mb.by_uid_mut(uid) else { continue };
        if op.starts_with("+FLAGS") {
            for f in &flags {
                if !msg.has_flag(f) {
                    msg.flags.push(f.clone());
                }
            }
        } else if op.starts_with("-FLAGS") {
            msg.flags.retain(|f| !flags.iter().any(|n| n.eq_ignore_ascii_case(f)));
        } else {
            msg.flags = flags.clone();
        }
        msg.modseq = next_modseq;
        touched.push(uid);
    }

    let mut r = Response::ok("STORE completed");
    if !silent {
        for uid in touched {
            let seq = mb.seq_of(uid).unwrap_or(0);
            let msg = mb.by_uid(uid).unwrap();
            r = r.line(format!(
                "* {} FETCH (UID {} FLAGS ({}))",
                seq,
                uid,
                msg.flags.join(" ")
            ));
        }
    }
    r
}

/// Gmail's `STORE +X-GM-LABELS (...)` (X-GM-EXT-1; `-` removes, neither
/// replaces): the labels are astrings, quoted when they hold a space.
/// Answered, as Gmail does, with each
/// message's labels in an untagged FETCH. A server without the extension
/// knows no such item: BAD, as a real one answers. The group is not read
/// quote-aware: a label holding an unbalanced paren is not modelled.
fn store_labels(cmd: &Command, state: &mut ServerState, sess: &Session, set: &str, op: &str, mut args: &str) -> Response {
    if !state.has_cap("X-GM-EXT-1") {
        return Response::bad("Unknown STORE data item");
    }
    let group = next_group(&mut args).unwrap_or_default();
    let mut rest = group.as_str();
    let labels: Vec<String> = std::iter::from_fn(|| next_arg(&mut rest)).collect();
    let Some(mb) = selected_mut(state, sess) else {
        return Response::bad("No mailbox selected");
    };
    let universe: Vec<u32> = if cmd.is_uid { mb.messages.iter().map(|m| m.uid).collect() } else { (1..=mb.messages.len() as u32).collect() };
    let mut r = Response::ok("STORE completed");
    for id in expand_set(set, &universe) {
        let uid = if cmd.is_uid { id } else { mb.messages[id as usize - 1].uid };
        let Some(msg) = mb.by_uid_mut(uid) else { continue };
        if op.starts_with('+') {
            for l in &labels {
                if !msg.labels.contains(l) {
                    msg.labels.push(l.clone());
                }
            }
        } else if op.starts_with('-') {
            msg.labels.retain(|l| !labels.contains(l));
        } else {
            msg.labels = labels.clone();
        }
        let now: Vec<String> = msg.labels.iter().map(|l| quoted(l)).collect();
        let seq = mb.seq_of(uid).unwrap_or(0);
        r = r.line(format!("* {} FETCH (X-GM-LABELS ({}) UID {})", seq, now.join(" "), uid));
    }
    r
}

fn do_copy(cmd: &Command, state: &mut ServerState, sess: &Session, is_move: bool) -> Response {
    let mut args = cmd.args.as_str();
    let set = next_arg(&mut args).unwrap_or_default();
    let dest_name = next_arg(&mut args).unwrap_or_default();

    if state.find(&dest_name).is_none() {
        return Response::no("[TRYCREATE] Destination mailbox does not exist");
    }
    let Some(src) = selected(state, sess) else {
        return Response::bad("No mailbox selected");
    };
    let universe: Vec<u32> = src.messages.iter().map(|m| m.uid).collect();
    let targets = expand_set(&set, &universe);
    let moved: Vec<Message> = targets
        .iter()
        .filter_map(|u| src.by_uid(*u).cloned())
        .collect();
    let src_validity = src.uid_validity;
    let src_name = src.name.clone();
    let src_is_all_mail = src.is_all_mail();

    // Gmail's label model: filing a message under Trash takes it out of every
    // other folder it was in (All Mail included), so the one copy left is the
    // Trash one. Any other destination just adds a label.
    let dest_is_trash = state.find(&dest_name).is_some_and(|d| d.is_trash());
    let gmail_trash = state.gmail && dest_is_trash;
    // Moving out of All Mail into a label folder adds the label; All Mail
    // keeps the message (a Gmail message cannot leave All Mail except for
    // Trash and Spam).
    let dest_is_spam = state.find(&dest_name).is_some_and(|d| d.is_spam());
    let keep_source = state.gmail && src_is_all_mail && !dest_is_trash && !dest_is_spam;
    let bump = state.has_cap("QRESYNC");

    let dest = state.find_mut(&dest_name).unwrap();
    let dest_validity = dest.uid_validity;
    let mut new_uids = Vec::new();
    for mut m in moved.clone() {
        // Trash holds one copy per X-GM-MSGID: a second COPY of a message
        // already there points at the copy that is.
        if gmail_trash {
            if let Some(there) = m.gm_msgid.and_then(|g| dest.messages.iter().find(|x| x.gm_msgid == Some(g))) {
                new_uids.push(there.uid);
                continue;
            }
        }
        m.uid = dest.uid_next;
        new_uids.push(dest.uid_next);
        dest.add(m);
    }

    // COPYUID is RFC 4315 (UIDPLUS). A server without it says nothing about the
    // destination uids, and a client that guesses them addresses the wrong
    // message — so the mock stays silent too when the cap is off.
    //
    // Where it goes differs by command: RFC 4315 puts COPY's in the TAGGED OK,
    // RFC 6851 puts MOVE's in an untagged OK ahead of the EXPUNGEs.
    // Nothing copied: no COPYUID either, as Gmail answers.
    let copyuid = (state.has_cap("UIDPLUS") && !targets.is_empty()).then(|| {
        format!(
            "COPYUID {} {} {}",
            dest_validity,
            targets.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(","),
            new_uids.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(","),
        )
    });

    let mut r = match (&copyuid, is_move) {
        (Some(c), false) => Response::ok(&format!("[{}] COPY completed", c)),
        (Some(c), true) => Response::ok("MOVE completed").line(format!("* OK [{}] Copied", c)),
        (None, m) => Response::ok(if m { "MOVE completed" } else { "COPY completed" }),
    };

    // What the selected mailbox reports is read before anything leaves it.
    if is_move && !keep_source {
        let src = state.find(&src_name).unwrap();
        for line in removal_lines(sess, src, &targets) {
            r = r.line(line);
        }
    }
    if gmail_trash {
        let ids: Vec<u64> = moved.iter().filter_map(|m| m.gm_msgid).collect();
        for mb in state.mailboxes.iter_mut() {
            if mb.is_trash() || mb.is_spam() {
                continue;
            }
            let gone: Vec<u32> = mb
                .messages
                .iter()
                .filter(|m| m.gm_msgid.is_some_and(|g| ids.contains(&g)))
                .map(|m| m.uid)
                .collect();
            mb.expunge(&gone, bump);
        }
    }
    if is_move && !keep_source {
        state.find_mut(&src_name).unwrap().expunge(&targets, bump);
    }
    let _ = src_validity;
    r
}

fn do_expunge(cmd: &Command, state: &mut ServerState, sess: &Session) -> Response {
    let bump = state.has_cap("QRESYNC");
    let gmail = state.gmail;
    let Some(mb) = selected_mut(state, sess) else {
        return Response::bad("No mailbox selected");
    };

    // UID EXPUNGE (RFC 4315) scopes the expunge to the given UIDs.
    let scope: Option<Vec<u32>> = if cmd.is_uid && !cmd.args.trim().is_empty() {
        let universe: Vec<u32> = mb.messages.iter().map(|m| m.uid).collect();
        Some(expand_set(cmd.args.trim(), &universe))
    } else {
        None
    };

    let doomed: Vec<u32> = mb
        .messages
        .iter()
        .filter(|m| m.has_flag("\\Deleted"))
        .filter(|m| scope.as_ref().map_or(true, |s| s.contains(&m.uid)))
        .map(|m| m.uid)
        .collect();

    // Gmail's label model: All Mail is the last place a message lives, and
    // Gmail's default for "expunged from the last visible folder" is to
    // archive it. The expunge is accepted and the message stays, \Deleted
    // dropped: only a move to Trash (or Spam) takes it out of All Mail.
    if gmail && mb.is_all_mail() {
        for m in mb.messages.iter_mut().filter(|m| doomed.contains(&m.uid)) {
            m.flags.retain(|f| !f.eq_ignore_ascii_case("\\Deleted"));
        }
        return Response::ok("EXPUNGE completed");
    }

    let mut r = Response::ok("EXPUNGE completed");
    for line in removal_lines(sess, mb, &doomed) {
        r = r.line(line);
    }
    mb.expunge(&doomed, bump);
    r
}

fn do_append(cmd: &Command, state: &mut ServerState) -> Response {
    let mut args = cmd.args.as_str();
    let name = next_arg(&mut args).unwrap_or_default();
    // Optional flag list and optional date-time precede the literal marker.
    let flags = next_group(&mut args);
    let date = if args.trim_start().starts_with('"') { next_arg(&mut args) } else { None };

    // Gmail files mail it already holds as one more label on that message, and
    // everything it takes in also in All Mail.
    let mut gm_msgid = None;
    if state.gmail {
        let held = state.mailboxes.iter().filter(|mb| mb.is_all_mail()).flat_map(|mb| &mb.messages).find(|m| m.raw == cmd.literal);
        gm_msgid = held.and_then(|m| m.gm_msgid);
        if gm_msgid.is_none() {
            let id = state.next_gm_msgid;
            state.next_gm_msgid += 1;
            gm_msgid = Some(id);
            if let Some(all) = state.mailboxes.iter_mut().find(|mb| mb.is_all_mail() && !mb.name.eq_ignore_ascii_case(&name)) {
                let mut copy = Message::exact(all.uid_next, cmd.literal.clone());
                copy.gm_msgid = Some(id);
                all.add(copy);
            }
        }
    }

    let Some(mb) = state.find_mut(&name) else {
        return Response::no("[TRYCREATE] Mailbox does not exist");
    };
    let uid = mb.uid_next;
    let validity = mb.uid_validity;
    let modseq = mb.highest_modseq + 1;
    let mut msg = Message::exact(uid, cmd.literal.clone());
    msg.gm_msgid = gm_msgid;
    // A real server keeps what APPEND was given: a migrated message arriving
    // unread and unflagged is the whole point of sending the flag list.
    if let Some(f) = flags {
        msg.flags = f.split_whitespace().map(|s| s.to_string()).collect();
    }
    if let Some(d) = date {
        msg.internal_date = d;
    }
    msg.modseq = modseq;
    mb.add(msg);
    mb.highest_modseq = modseq;

    // APPENDUID is RFC 4315 (UIDPLUS), like COPYUID: a server without it says
    // nothing about the uid, and the client has to find the message itself.
    if state.has_cap("UIDPLUS") {
        Response::ok(&format!("[APPENDUID {} {}] APPEND completed", validity, uid))
    } else {
        Response::ok("APPEND completed")
    }
}
