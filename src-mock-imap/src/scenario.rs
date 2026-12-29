//! Scenario = server state + a list of faults.
//!
//! Every fault here exists because a real provider did it to us in production.
//! Add faults with the regression test that needs them, not speculatively.

use crate::state::{GmailMsg, Mailbox, ServerState, GMAIL_ALL_MAIL, GMAIL_SPAM, GMAIL_TRASH};
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum Trigger {
    /// Every occurrence of a command. Match is on the command word,
    /// uppercase, without the `UID ` prefix — e.g. "SEARCH", "FETCH", "APPEND".
    OnCommand(String),
    /// The nth occurrence (1-based) of a command.
    OnNthCommand(String, usize),
    /// Fires on every TCP connection, right after it is accepted.
    OnConnect,
    /// Fires only on the nth (1-based) TCP connection accepted, right after
    /// it is accepted — a first attempt that stalls and a retry that must not.
    OnNthConnect(usize),
    /// Every occurrence of a command whose arguments contain `needle`
    /// (case-insensitive). The only way to fault one FETCH shape and not the
    /// others: a body read is `BODY.PEEK[]`, a header page is
    /// `BODY.PEEK[HEADER.FIELDS (…)]`, and both arrive as "FETCH". An APPEND
    /// is also matched on the message it uploads, and a FETCH of one message's
    /// whole body on that message's Subject, so a needle in a Subject faults
    /// that one message only.
    OnCommandWith(String, String),
    /// The nth occurrence (1-based) of a command whose arguments contain
    /// `needle` (case-insensitive). Unlike `OnNthCommand`, unrelated commands
    /// with the same verb do not consume the ordinal.
    OnNthCommandWith(String, String, usize),
}

impl Trigger {
    pub fn on(cmd: &str) -> Self {
        Trigger::OnCommand(cmd.to_uppercase())
    }
    pub fn nth(cmd: &str, n: usize) -> Self {
        Trigger::OnNthCommand(cmd.to_uppercase(), n)
    }
    pub fn with(cmd: &str, needle: &str) -> Self {
        Trigger::OnCommandWith(cmd.to_uppercase(), needle.to_uppercase())
    }
    pub fn nth_with(cmd: &str, needle: &str, n: usize) -> Self {
        Trigger::OnNthCommandWith(cmd.to_uppercase(), needle.to_uppercase(), n)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum Action {
    /// Stall before responding. Hostinger's post-SMTP APPEND went silent 15s+.
    Delay(Duration),

    /// Emit a well-formed untagged line before the real response.
    /// e.g. `* OK Still here`
    InjectUntagged(String),

    /// Splice text INTO the first response line with no CRLF break.
    ///
    /// This is the Purelymail keepalive bug: `* OK Still here` landed inside a
    /// `* SEARCH 1 2 3 ...` line, producing `* SEARCH 1 2 * OK Still here3 4`.
    /// No real server can be asked to do this on demand — it is the single most
    /// important fault this mock provides.
    InjectMidLine(String),

    /// Replace the entire response (untagged + tagged) with raw bytes.
    /// Used for ESEARCH-where-SEARCH-expected and malformed literals.
    /// `{tag}` is substituted with the command's tag.
    RespondRaw(String),

    /// `RespondRaw` for a reply that is not valid UTF-8 — a Latin-1 filename in
    /// a BODYSTRUCTURE param, say, which a `String` cannot carry. `{tag}` is
    /// substituted the same way; write CRLF as real bytes.
    RespondRawBytes(Vec<u8>),

    /// Replace the tagged result: ("NO"|"BAD"|"BYE", text). Untagged data suppressed.
    Respond(String, String),

    /// Answer the command with this tagged status ("NO" | "BAD") and text and
    /// do NOT run it: nothing changes on the server. `Respond` runs the
    /// command first and only rewrites the reply, which is the wrong model for
    /// a provider that turns a command away (`NO [THROTTLED] ...`, Gmail's
    /// `NO [ALERT] Account exceeded command or bandwidth limits`): a STORE
    /// that "failed" must not have set the flag. Checked before dispatch.
    RefuseWith(String, String),

    /// Send an untagged `* BYE <text>` and close the socket, without running
    /// the command. A server that hangs up on a client that went over a limit.
    ByeAndClose(String),

    /// Close the socket without responding.
    DropConnection,

    /// Close every OTHER connection parked in IDLE, with no EXISTS for this
    /// command's change, then run the command as usual. On an APPEND matched
    /// by a Subject needle it delivers one message while the watcher is gone:
    /// only a sync on reconnect can find it (`ServerState::idle_drops`).
    DropIdlers,

    /// Send only the first N bytes of the response, then keep the socket open.
    TruncateResponse(usize),

    /// Send only the first N bytes of the response, then go silent with the
    /// socket held open until the client closes it: a peer that died
    /// mid-reply. Unlike `TruncateResponse`, no EOF ever tells the client.
    StallMidResponse(usize),

    /// Write the response in N-byte chunks with a flush between each,
    /// forcing the client's parser to handle TCP fragmentation.
    SplitWrites(usize),

    /// CONDSTORE FETCH reports changed flags but never the vanished UIDs —
    /// exactly how expunges get missed on a delta sync.
    OmitExpunged,

    /// Return only this fraction (0.0–1.0) of matching UIDs from SEARCH.
    /// Server-side pagination that silently truncates.
    PartialSearchResult(f32),

    /// Report a UIDNEXT that does not match the actual highest UID + 1.
    LieUidNext(u32),

    /// Report a different UIDVALIDITY on SELECT, forcing a full resync.
    BumpUidValidity,

    /// After N responses, delay every subsequent one — bulk-operation throttling.
    ThrottleAfter(usize, Duration),

    /// Replace the nth (1-based) untagged FETCH item with a line the strict
    /// grammar cannot parse and that names no UID: `* 999 FETCH (UID notanumber
    /// FLAGS ())`.
    ///
    /// B4 in the parity audit. Before the vendored parser's lenient read, the
    /// decoder stopped advancing after such a line, so one item cost every item
    /// behind it and the page came back SHORT. Now it yields an empty row: the
    /// page keeps every other item and reports one skipped, unnamed. The
    /// keepalive splice (`InjectMidLine`) is what still kills a page.
    CorruptFetchItem(usize),

    /// Replace the untagged FETCH item carrying this UID with a line the
    /// strict grammar cannot read, keeping its own `* <seq>` and `UID <n>`.
    /// The vendored parser's lenient read yields an EMPTY row for it: a list
    /// that never reached its closing paren carries nothing, not even the UID,
    /// so the page keeps every other item and reports one skipped item it
    /// cannot name. The seq and UID are named in the daemon's warn line.
    ///
    /// Unlike `CorruptFetchItem`, which is addressed by position, this one is
    /// addressed by UID and so survives a re-fetch of a different range. It
    /// covers `UID FETCH` too: the mock strips the `UID ` prefix, so both
    /// arrive as `FETCH`.
    PoisonFetchUid(u32),
}

impl Action {
    /// `NO [THROTTLED] ...`: the command was turned away, retry later.
    pub fn throttled() -> Action {
        Action::RefuseWith("NO".into(), "[THROTTLED] Too many commands, slow down".into())
    }

    /// Gmail's daily/burst cap: `NO [ALERT] Account exceeded command or
    /// bandwidth limits. (Failure)`. Neither "exceeded bandwidth" nor
    /// "throttled" appears in it.
    pub fn gmail_bandwidth_limit() -> Action {
        Action::RefuseWith(
            "NO".into(),
            "[ALERT] Account exceeded command or bandwidth limits. (Failure)".into(),
        )
    }

    /// The same cap with the RFC 5530 code a server may add: `[OVERQUOTA]`.
    pub fn overquota() -> Action {
        Action::RefuseWith(
            "NO".into(),
            "[OVERQUOTA] Account exceeded command or bandwidth limits. (Failure)".into(),
        )
    }

    /// `NO [ALERT] Too many simultaneous connections.`
    pub fn too_many_connections() -> Action {
        Action::RefuseWith("NO".into(), "[ALERT] Too many simultaneous connections. (Failure)".into())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Fault {
    pub trigger: Trigger,
    pub action: Action,
}

/// The SMTP listener's behaviour. It runs on its own port beside the IMAP one
/// (`MockImap::smtp_port`) and accepts everything by default.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct SmtpScenario {
    /// A recipient whose address contains this needle (case-insensitive) is
    /// refused with `550` at RCPT TO. `None` accepts every recipient.
    ///
    /// Recipient-scoped rather than a global on/off because one mock server
    /// serves a whole e2e run: a per-run switch cannot be flipped by a single
    /// spec, but the address a spec types is its own.
    pub refuse_recipient: Option<String>,
    /// A message whose bytes contain this needle is recorded as accepted and
    /// the connection is then closed with no reply to DATA: the server took
    /// it, the client never heard (a phone that lost its network after the
    /// upload). `None` answers every message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drop_after_data: Option<String>,
    /// The first this many MAIL FROM commands get no reply and a closed
    /// connection: it was lost before any message left.
    #[serde(skip_serializing_if = "is_zero")]
    pub drop_at_mail: usize,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Scenario {
    pub state: ServerState,
    pub faults: Vec<Fault>,
    /// Greeting line sent on connect. Default: `* OK MockIMAP ready`
    pub greeting: Option<String>,
    pub smtp: SmtpScenario,
    /// A mock token endpoint (`oauth::MockOAuth`) in another process: XOAUTH2
    /// sign-ins are accepted only with a token it issued and that has not
    /// expired. The e2e harness sets it; in-process tests pass a check to
    /// `MockImap::start_checked` instead.
    #[serde(rename = "tokenCheckOrigin")]
    pub token_check_origin: Option<String>,
}

impl Scenario {
    pub fn new() -> Self {
        Scenario {
            state: ServerState::default(),
            faults: vec![],
            greeting: None,
            smtp: SmtpScenario::default(),
            token_check_origin: None,
        }
    }

    /// Replace the mailbox set.
    pub fn mailboxes(mut self, mailboxes: Vec<Mailbox>) -> Self {
        self.state.mailboxes = mailboxes;
        self
    }

    pub fn mailbox(mut self, mb: Mailbox) -> Self {
        self.state.mailboxes.retain(|m| m.name != mb.name);
        self.state.mailboxes.push(mb);
        self
    }

    pub fn capabilities(mut self, caps: &[&str]) -> Self {
        self.state.capabilities = caps.iter().map(|c| c.to_string()).collect();
        self
    }

    /// What SELECT advertises as PERMANENTFLAGS. Default (None): the five
    /// system flags plus `\*`. A server that keeps fewer is what the
    /// flag-writing gate exists for.
    pub fn permanent_flags(mut self, flags: &[&str]) -> Self {
        self.state.permanent_flags = Some(flags.iter().map(|f| f.to_string()).collect());
        self
    }

    /// Add a capability the default set leaves out (`QRESYNC`): off by
    /// default so every existing scenario is unchanged.
    pub fn with_cap(mut self, cap: &str) -> Self {
        if !self.state.has_cap(cap) {
            self.state.capabilities.push(cap.to_string());
        }
        self
    }

    /// Drop a capability — the point is exercising our fallback paths.
    pub fn without_cap(mut self, cap: &str) -> Self {
        self.state.capabilities.retain(|c| !c.eq_ignore_ascii_case(cap));
        self
    }

    /// A server whose personal namespace is `INBOX<delimiter>` (Dovecot and
    /// Courier on many hosts): every folder lives under INBOX and a root-level
    /// CREATE is refused.
    pub fn inbox_namespace(mut self, delimiter: &str) -> Self {
        self.state.delimiter = delimiter.to_string();
        self.state.personal_namespace = Some(format!("INBOX{}", delimiter));
        self
    }

    /// A Gmail account: `X-GM-EXT-1`, the label model (`ServerState::gmail`),
    /// and INBOX plus the `[Gmail]` folders (`\All`, `\Trash`, `\Junk`).
    /// Add mail with `gmail_message`.
    pub fn gmail() -> Self {
        let mut s = Scenario::new();
        s.state.gmail = true;
        s.state.capabilities.push("X-GM-EXT-1".to_string());
        s.state.mailboxes = vec![
            Mailbox::new("INBOX"),
            Mailbox::new("[Gmail]").with_attrs(&["\\Noselect", "\\HasChildren"]),
            Mailbox::new(GMAIL_ALL_MAIL).with_attrs(&["\\HasNoChildren", "\\All"]),
            Mailbox::new(GMAIL_TRASH).with_attrs(&["\\HasNoChildren", "\\Trash"]),
            Mailbox::new(GMAIL_SPAM).with_attrs(&["\\HasNoChildren", "\\Junk"]),
        ];
        s
    }

    /// Place a Gmail message: one copy per label folder plus one in All Mail,
    /// sharing an X-GM-MSGID, each with its own uid. Missing label folders are
    /// created.
    pub fn gmail_message(mut self, msg: GmailMsg) -> Self {
        self.state.add_gmail_message(msg);
        self
    }

    /// Refuse what the server did not advertise instead of tolerating it (see
    /// `ServerState::strict_caps`). Combine with `without_cap("MOVE")` /
    /// `without_cap("UIDPLUS")` to drive a client's refusal paths.
    pub fn strict_caps(mut self) -> Self {
        self.state.strict_caps = true;
        self
    }

    pub fn greeting(mut self, g: &str) -> Self {
        self.greeting = Some(g.to_string());
        self
    }

    /// Refuse any SMTP recipient whose address contains `needle`.
    pub fn smtp_refuse(mut self, needle: &str) -> Self {
        self.smtp.refuse_recipient = Some(needle.to_string());
        self
    }

    /// Accept any SMTP message containing `needle`, then hang up without the
    /// final reply.
    pub fn smtp_drop_after_data(mut self, needle: &str) -> Self {
        self.smtp.drop_after_data = Some(needle.to_string());
        self
    }

    /// Close the first `n` SMTP connections at MAIL FROM.
    pub fn smtp_drop_at_mail(mut self, n: usize) -> Self {
        self.smtp.drop_at_mail = n;
        self
    }

    pub fn fault(mut self, trigger: Trigger, action: Action) -> Self {
        self.faults.push(Fault { trigger, action });
        self
    }
}
