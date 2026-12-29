//! Scriptable mock IMAP server for MailVault tests — plus a minimal SMTP
//! listener on a second port, so a send can succeed in a test (see `smtp.rs`).
//!
//! Plaintext TCP on loopback — no TLS. TLS is `async_native_tls`'s job, not ours,
//! and putting a cert here would mean an accept-invalid-certs hatch in production
//! code. The client skips its TLS wrap when `MAILVAULT_IMAP_PLAINTEXT=1` **and**
//! the address is loopback.
//!
//! Blocking `std::net` + one thread per connection: no async runtime, so it works
//! from `async-std` tests in `mailvault-core` and `tokio` tests in the daemon
//! alike, and `Delay` faults are a plain `thread::sleep`.
//!
//! ```no_run
//! use mock_imap::{MockImap, Scenario, state::{Mailbox, synthetic_mailbox}};
//! let server = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 3)));
//! // point ImapConfig at server.host()/server.port(), and SMTP at server.smtp_port()
//! ```

pub mod commands;
pub mod encode;
pub mod oauth;
pub mod scenario;
mod smtp;
pub mod state;

pub use scenario::{Action, Fault, Scenario, SmtpScenario, Trigger};
pub use state::{GmailMsg, Mailbox, Message, ServerState};

use commands::{Command, Response, Session};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::sync::mpsc;
use std::time::Duration;

pub struct MockImap {
    addr: SocketAddr,
    smtp_addr: SocketAddr,
    state: Arc<Mutex<ServerState>>,
    stop: Arc<AtomicBool>,
    /// Every command line the server received, in order. Test assertions read this
    /// to prove *what the client sent*, which is often the actual thing under test.
    log: Arc<Mutex<Vec<String>>>,
    faults: Arc<Mutex<Vec<Fault>>>,
    counts: Arc<Mutex<HashMap<String, usize>>>,
    /// Accepted TCP connections. Proves whether a session was reused or replaced.
    connections: Arc<AtomicUsize>,
    /// Most connections open at once, for a client's connection budget.
    peak: Arc<AtomicUsize>,
    /// What the SMTP listener took in — see `smtp.rs`.
    smtp: Arc<smtp::SmtpRecorder>,
    command_pause: Arc<Mutex<Option<CommandPauseArm>>>,
    /// Every accepted IMAP socket, for `drop_connections`.
    sockets: Arc<Mutex<Vec<TcpStream>>>,
}

struct CommandPauseArm {
    name: String,
    nth: usize,
    seen: usize,
    entered: mpsc::Sender<()>,
    release: mpsc::Receiver<()>,
}

/// One command is stopped after its literal is read and before server mutation.
pub struct CommandPause {
    entered: mpsc::Receiver<()>,
    release: Option<mpsc::Sender<()>>,
}
impl CommandPause {
    pub fn entered(&self, timeout: Duration) -> bool { self.entered.recv_timeout(timeout).is_ok() }
    pub fn release(&mut self) { if let Some(tx) = self.release.take() { let _ = tx.send(()); } }
}
impl Drop for CommandPause {
    fn drop(&mut self) { self.release(); }
}

impl MockImap {
    pub fn start(scenario: Scenario) -> MockImap {
        let check = scenario
            .token_check_origin
            .clone()
            .map(|origin| Arc::new(oauth::RemoteTokenCheck { origin }) as Arc<dyn oauth::TokenCheck>);
        Self::start_with(scenario, check)
    }

    /// `start`, with XOAUTH2 sign-ins (IMAP and SMTP) accepted only when
    /// `check` accepts the bearer token, and a session whose token stopped
    /// being valid (expired, revoked) dropped at its next command, as a
    /// provider does when it notices.
    pub fn start_checked(scenario: Scenario, check: Arc<dyn oauth::TokenCheck>) -> MockImap {
        Self::start_with(scenario, Some(check))
    }

    fn start_with(scenario: Scenario, check: Option<Arc<dyn oauth::TokenCheck>>) -> MockImap {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock imap");
        let addr = listener.local_addr().expect("local_addr");
        let state = Arc::new(Mutex::new(scenario.state.clone()));
        let stop = Arc::new(AtomicBool::new(false));
        let log = Arc::new(Mutex::new(Vec::new()));
        let connections = Arc::new(AtomicUsize::new(0));
        let live = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let counts: Arc<Mutex<HashMap<String, usize>>> = Arc::new(Mutex::new(HashMap::new()));
        let command_pause = Arc::new(Mutex::new(None));
        let sockets = Arc::new(Mutex::new(Vec::new()));
        let faults = Arc::new(Mutex::new(scenario.faults.clone()));
        let smtp_recorder = Arc::new(smtp::SmtpRecorder::new());
        let smtp_addr = smtp::start(scenario.smtp.clone(), stop.clone(), smtp_recorder.clone(), check.clone());

        {
            let state = state.clone();
            let stop = stop.clone();
            let log = log.clone();
            let connections = connections.clone();
            let (live, peak) = (live.clone(), peak.clone());
            let faults = faults.clone();
            let counts = counts.clone();
            let command_pause = command_pause.clone();
            let sockets = sockets.clone();
            let check = check.clone();
            let greeting = scenario
                .greeting
                .clone()
                .unwrap_or_else(|| "* OK MockIMAP ready".to_string());

            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    let Ok(conn) = conn else { continue };
                    if let Ok(socket) = conn.try_clone() {
                        sockets.lock().unwrap().push(socket);
                    }
                    let conn_no = connections.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(live.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    let open = Open(live.clone());
                    let (state, log, faults, counts, greeting, check, command_pause) = (
                        state.clone(),
                        log.clone(),
                        faults.clone(),
                        counts.clone(),
                        greeting.clone(),
                        check.clone(),
                        command_pause.clone(),
                    );
                    std::thread::spawn(move || {
                        let socket = conn.try_clone();
                        let _ = handle_conn(conn, state, log, faults, counts, greeting, open, conn_no, check, command_pause);
                        // `sockets` holds a clone: without this a dropped connection stays open.
                        if let Ok(socket) = socket {
                            let _ = socket.shutdown(std::net::Shutdown::Both);
                        }
                    });
                }
            });
        }

        MockImap { addr, smtp_addr, state, stop, log, faults, counts, connections, peak, smtp: smtp_recorder, command_pause, sockets }
    }

    pub fn pause_command(&self, name: &str) -> CommandPause {
        self.pause_command_nth(name, 1)
    }

    pub fn pause_command_nth(&self, name: &str, nth: usize) -> CommandPause {
        assert!(nth > 0);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let mut arm = self.command_pause.lock().unwrap();
        assert!(arm.is_none(), "only one command pause can be armed");
        *arm = Some(CommandPauseArm { name: name.to_uppercase(), nth, seen: 0, entered: entered_tx, release: release_rx });
        CommandPause { entered: entered_rx, release: Some(release_tx) }
    }

    /// Change provider state/faults without changing the account endpoint.
    /// Sessions stay connected; command logs and command-fault ordinals start fresh.
    pub fn reset_scenario(&self, scenario: Scenario) {
        *self.state.lock().unwrap() = scenario.state;
        *self.faults.lock().unwrap() = scenario.faults;
        self.counts.lock().unwrap().clear();
        self.log.lock().unwrap().clear();
    }

    /// Close every IMAP connection open now, as a server or a network change
    /// does to connections that sit idle. New connections are accepted.
    pub fn drop_connections(&self) {
        for socket in self.sockets.lock().unwrap().drain(..) {
            let _ = socket.shutdown(std::net::Shutdown::Both);
        }
    }

    pub fn host(&self) -> String {
        self.addr.ip().to_string()
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// The SMTP listener's port — a different one from `port()`, so a fixture
    /// that names both is telling the truth about each.
    pub fn smtp_port(&self) -> u16 {
        self.smtp_addr.port()
    }

    pub fn smtp_addr(&self) -> SocketAddr {
        self.smtp_addr
    }

    /// Raw RFC 5322 bytes of every message SMTP accepted, in order. The mock
    /// files none of them anywhere: MailVault APPENDs its own Sent copy over
    /// IMAP once the send returns.
    pub fn sent_messages(&self) -> Vec<Vec<u8>> {
        self.smtp.accepted.lock().unwrap().clone()
    }

    /// Every SMTP command line received, in order. DATA content is not one.
    pub fn smtp_commands(&self) -> Vec<String> {
        self.smtp.log.lock().unwrap().clone()
    }

    /// Snapshot of server state — assert here that a write actually landed.
    pub fn state(&self) -> ServerState {
        self.state.lock().unwrap().clone()
    }

    /// Change server state from the test while a client is connected — new mail
    /// arriving, a flag set by another client. An IDLE'd connection reports it.
    pub fn mutate(&self, f: impl FnOnce(&mut ServerState)) {
        f(&mut self.state.lock().unwrap());
    }

    /// Every command line received, in order.
    pub fn commands(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }

    /// TCP connections accepted so far. A pooled session that was reused adds
    /// nothing here; a discarded-and-replaced one adds exactly one.
    ///
    /// The `Drop` impl opens one wake-up connection, so read this while the
    /// server is still alive.
    pub fn connection_count(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }

    /// Most connections that were open at the same time.
    pub fn peak_connections(&self) -> usize {
        self.peak.load(Ordering::SeqCst)
    }

    /// Count of received command lines whose uppercase form contains `needle`.
    pub fn count_commands(&self, needle: &str) -> usize {
        let needle = needle.to_uppercase();
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter(|l| l.to_uppercase().contains(&needle))
            .count()
    }
}

impl Drop for MockImap {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wake the blocking accept() so each listener thread can exit.
        let _ = TcpStream::connect(self.addr);
        let _ = TcpStream::connect(self.smtp_addr);
    }
}

// ── connection handling ─────────────────────────────────────────────────────

/// One open connection in the live count; closing it (drop) takes it out.
struct Open(Arc<AtomicUsize>);

impl Drop for Open {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn handle_conn(
    conn: TcpStream,
    state: Arc<Mutex<ServerState>>,
    log: Arc<Mutex<Vec<String>>>,
    faults: Arc<Mutex<Vec<Fault>>>,
    counts: Arc<Mutex<HashMap<String, usize>>>,
    greeting: String,
    open: Open,
    conn_no: usize,
    check: Option<Arc<dyn oauth::TokenCheck>>,
    command_pause: Arc<Mutex<Option<CommandPauseArm>>>,
) -> std::io::Result<()> {
    // The bearer token this session signed in with, when a check is on.
    let mut signed_in_with: Option<(String, String)> = None;
    let mut open = Some(open);
    conn.set_nodelay(true)?;
    let mut out = conn.try_clone()?;
    let mut reader = BufReader::new(conn);
    let mut sess = Session::default();
    let mut responses_sent = 0usize;

    // OnConnect/OnNthConnect faults fire before the greeting.
    let connect_actions: Vec<Action> = faults.lock().unwrap()
        .iter()
        .filter(|f| match &f.trigger {
            Trigger::OnConnect => true,
            Trigger::OnNthConnect(n) => *n == conn_no,
            _ => false,
        })
        .map(|f| f.action.clone())
        .collect();
    for a in &connect_actions {
        match a {
            Action::Delay(d) => std::thread::sleep(*d),
            Action::DropConnection => return Ok(()),
            _ => {}
        }
    }
    write_line(&mut out, greeting.as_bytes())?;

    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        let line = line.trim_end_matches(['\r', '\n']).to_string();
        if line.is_empty() {
            continue;
        }
        // Everything but IDLE is logged here. IDLE logs itself, inside
        // `idle_loop` and AFTER its baseline snapshot: a test that waits for
        // the IDLE line and then mutates the mailbox must not be able to slip
        // its change in between the two, or the change is never reported.
        if !commands::parse_command(&line).is_some_and(|c| c.name == "IDLE") {
            log.lock().unwrap().push(line.clone());
        }

        // A trailing {n} / {n+} means a literal follows.
        let typed_ascii = line.is_ascii();
        let (line, literal) = if commands::parse_command(&line).is_some_and(|c| c.name == "SEARCH") {
            (read_search_literals(line, &mut reader, &mut out)?, Vec::new())
        } else {
            read_literal(&line, &mut reader, &mut out)?
        };

        let Some(mut cmd) = commands::parse_command(&line) else {
            write_line(&mut out, b"* BAD Unparseable command")?;
            continue;
        };
        cmd.literal = literal;
        // A quoted string is 7-bit (RFC 3501 §4.3, §9): Gmail refuses a SEARCH
        // that puts UTF-8 in one instead of in a literal.
        if cmd.name == "SEARCH" && !typed_ascii {
            write_line(&mut out, format!("{} BAD Could not parse command", cmd.tag).as_bytes())?;
            continue;
        }

        let arm = {
            let mut pending = command_pause.lock().unwrap();
            if let Some(arm) = pending.as_mut() {
                if arm.name == cmd.name { arm.seen += 1; }
            }
            if pending.as_ref().is_some_and(|arm| arm.name == cmd.name && arm.seen == arm.nth) { pending.take() } else { None }
        };
        if let Some(arm) = arm {
            let _ = arm.entered.send(());
            let _ = arm.release.recv();
        }

        // A token that stopped being valid (expired, revoked) ends the session
        // at its next command, when the check says the provider does that.
        if let (Some(check), Some((_, token))) = (&check, &signed_in_with) {
            if check.ends_session(token) {
                write_line(&mut out, b"* BYE Session invalidated - AccessTokenExpired")?;
                return Ok(());
            }
        }

        // AUTHENTICATE needs a continuation round-trip before it can be dispatched.
        if cmd.name == "AUTHENTICATE" {
            write_line(&mut out, b"+ ")?;
            let mut blob = String::new();
            reader.read_line(&mut blob)?;
            if let Some(check) = &check {
                let accepted = match oauth::parse_xoauth2(&blob) {
                    Some((user, token)) => {
                        let ok = check.check("imap", &user, &token);
                        if ok {
                            signed_in_with = Some((user, token));
                        }
                        ok
                    }
                    None => false,
                };
                if !accepted {
                    write_line(
                        &mut out,
                        format!("{} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)", cmd.tag).as_bytes(),
                    )?;
                    continue;
                }
            }
            sess.authenticated = true;
            write_line(
                &mut out,
                format!("{} OK AUTHENTICATE completed", cmd.tag).as_bytes(),
            )?;
            continue;
        }

        let mut haystack = fault_haystack(&cmd.args, &cmd.literal);
        if let Some(subject) = commands::fetched_subject(&cmd, &state.lock().unwrap(), &sess) {
            haystack = format!("{haystack} {subject}");
        }
        let actions = match_faults(&faults.lock().unwrap(), &cmd.name, &haystack, &counts);

        if actions.contains(&Action::DropConnection) {
            return Ok(());
        }
        // Before the command runs, so the idler sees the drop first and never
        // reports the change this command makes.
        if actions.contains(&Action::DropIdlers) {
            state.lock().unwrap().idle_drops += 1;
        }
        for a in &actions {
            if let Action::Delay(d) = a {
                std::thread::sleep(*d);
            }
            if let Action::ThrottleAfter(n, d) = a {
                if responses_sent >= *n {
                    std::thread::sleep(*d);
                }
            }
        }

        // A refused command never runs: the tagged NO/BAD goes out and the
        // server state is exactly as it was. (`Respond` runs it first.)
        if let Some(text) = actions.iter().find_map(|a| match a {
            Action::ByeAndClose(t) => Some(t.clone()),
            _ => None,
        }) {
            // Counted closed before the BYE goes out, as `close_after` is.
            open.take();
            write_line(&mut out, format!("* BYE {}", text).as_bytes())?;
            return Ok(());
        }
        if let Some((status, text)) = actions.iter().find_map(|a| match a {
            Action::RefuseWith(s, t) => Some((s.clone(), t.clone())),
            _ => None,
        }) {
            write_line(&mut out, format!("{} {} {}", cmd.tag, status, text).as_bytes())?;
            responses_sent += 1;
            continue;
        }

        // IDLE parks this connection's thread instead of answering once, so it
        // cannot go through `dispatch`. It sits below fault matching on purpose:
        // a `Trigger::nth("IDLE", 1)` drop is how the reconnect path gets tested.
        if cmd.name == "IDLE" {
            idle_loop(&mut reader, &mut out, &state, &mut sess, &cmd.tag, &line, &log)?;
            continue;
        }

        let response = {
            let mut st = state.lock().unwrap();
            commands::dispatch(&cmd, &mut st, &mut sess, &actions)
        };
        let close_after = response.close_after;
        // Closed before the reply goes out, not after: once the client reads
        // it, it may open its next connection before this thread returns.
        if close_after {
            open.take();
        }

        let bytes = serialize(&cmd, response, &actions);
        emit(&mut out, &bytes, &actions)?;
        responses_sent += 1;

        // Silent until the client gives up on the socket and closes it.
        if actions.iter().any(|a| matches!(a, Action::StallMidResponse(_))) {
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
            return Ok(());
        }

        // A truncated response also closes the socket. Leaving it open would just
        // hang the client forever, which makes for a useless (and slow) test.
        let truncated = actions
            .iter()
            .any(|a| matches!(a, Action::TruncateResponse(_)));
        if close_after || truncated {
            return Ok(());
        }
    }
}

/// Capture the IDLE baseline before the continuation lets clients act.
fn idle_handshake(
    out: &mut impl Write,
    snapshot: impl FnOnce() -> (usize, u64, u64),
) -> std::io::Result<(usize, u64, u64)> {
    let baseline = snapshot();
    write_line(out, b"+ idling")?;
    Ok(baseline)
}

/// RFC 2177. Blocks this connection's thread until DONE, polling the shared
/// state every 50 ms and reporting what changed in the selected mailbox as a
/// real server would: EXISTS for new mail, FETCH FLAGS for a flag change.
///
/// ponytail: two known ceilings, both fine for what this mock is for — proving
/// the daemon's watcher wakes up and re-syncs the folder, which it does for
/// either shape.
///   1. A message count that DECREASES is reported as `* N EXISTS` too, where a
///      real server sends `* n EXPUNGE`. Track per-message removals and emit
///      EXPUNGE if a test ever has to tell the two apart.
///   2. Only the single message whose `modseq` equals the new highest is
///      reported as FETCH, so two STOREs inside one 50 ms window surface as
///      one. Remember the previous highest and report every message above it if
///      a test needs both.
fn idle_loop(
    reader: &mut BufReader<TcpStream>,
    out: &mut TcpStream,
    state: &Arc<Mutex<ServerState>>,
    sess: &mut Session,
    tag: &str,
    raw: &str,
    log: &Arc<Mutex<Vec<String>>>,
) -> std::io::Result<()> {
    let Some(name) = sess.selected.clone() else {
        log.lock().unwrap().push(raw.to_string());
        return write_line(out, format!("{} BAD No mailbox selected", tag).as_bytes());
    };
    let snapshot =
        |st: &ServerState| st.find(&name).map(|mb| (mb.messages.len(), mb.highest_modseq)).unwrap_or((0, 0));
    let (_, mut modseq, drops) = idle_handshake(out, || {
        let st = state.lock().unwrap();
        let (c, m) = snapshot(&st);
        (c, m, st.idle_drops)
    })?;
    // The continuation and this log entry follow the baseline, so either
    // observer can mutate the mailbox without losing its change.
    log.lock().unwrap().push(raw.to_string());
    reader.get_ref().set_read_timeout(Some(Duration::from_millis(50)))?;
    // `line` outlives the iteration on purpose. `read_line` APPENDS what it
    // read and keeps it on a WouldBlock, so a client whose DONE straddles the
    // 50 ms poll boundary would lose its first bytes to a fresh String.
    let mut line = String::new();
    let result = loop {
        match reader.read_line(&mut line) {
            Ok(0) => break Ok(()),
            Ok(_) => {
                let l = line.trim_end_matches(['\r', '\n']).to_string();
                line.clear();
                if l.is_empty() {
                    continue;
                }
                log.lock().unwrap().push(l.clone());
                if l.eq_ignore_ascii_case("DONE") {
                    break write_line(out, format!("{} OK IDLE terminated", tag).as_bytes());
                }
            }
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                let st = state.lock().unwrap();
                // Checked before the count, under the same lock the change
                // was made under: a dropped idler reports nothing.
                if st.idle_drops != drops {
                    break Err(std::io::Error::new(std::io::ErrorKind::ConnectionAborted, "idlers dropped by the scenario"));
                }
                let (c, m) = snapshot(&st);
                if c != sess.told_count {
                    write_line(out, format!("* {} EXISTS", c).as_bytes())?;
                    sess.told_count = c;
                }
                if m != modseq {
                    if let Some(msg) = st.find(&name).and_then(|mb| mb.messages.iter().find(|x| x.modseq == m)) {
                        let seq = st.find(&name).unwrap().seq_of(msg.uid).unwrap_or(0);
                        write_line(out, format!("* {} FETCH (FLAGS ({}))", seq, msg.flags.join(" ")).as_bytes())?;
                    }
                    modseq = m;
                }
            }
            Err(e) => break Err(e),
        }
    };
    reader.get_ref().set_read_timeout(None)?;
    result
}

/// If the command line ends in `{n}` or `{n+}`, read the literal.
/// Sync literals get a `+` continuation first; LITERAL+ (`{n+}`) does not.
fn read_literal(
    line: &str,
    reader: &mut BufReader<TcpStream>,
    out: &mut TcpStream,
) -> std::io::Result<(String, Vec<u8>)> {
    let Some(open) = line.rfind('{') else {
        return Ok((line.to_string(), Vec::new()));
    };
    if !line.ends_with('}') {
        return Ok((line.to_string(), Vec::new()));
    }
    let inner = &line[open + 1..line.len() - 1];
    let non_sync = inner.ends_with('+');
    let Ok(n) = inner.trim_end_matches('+').parse::<usize>() else {
        return Ok((line.to_string(), Vec::new()));
    };

    if !non_sync {
        write_line(out, b"+ Ready for literal data")?;
    }
    let mut buf = vec![0u8; n];
    reader.read_exact(&mut buf)?;

    // The rest of the command line follows the literal (usually just CRLF).
    let mut tail = String::new();
    reader.read_line(&mut tail)?;

    let head = line[..open].trim_end().to_string();
    Ok((format!("{} {}", head, tail.trim()).trim_end().to_string(), buf))
}

/// A SEARCH whose values may each be a literal: every `{n}` is asked for and
/// read, and stands in the returned line as a quoted string.
fn read_search_literals(mut line: String, reader: &mut BufReader<TcpStream>, out: &mut TcpStream) -> std::io::Result<String> {
    loop {
        let Some(open) = line.rfind('{') else { return Ok(line) };
        let Some(n) = line.strip_suffix('}').and_then(|l| l[open + 1..].parse::<usize>().ok()) else {
            return Ok(line);
        };
        write_line(out, b"+ Ready for literal data")?;
        let mut buf = vec![0u8; n];
        reader.read_exact(&mut buf)?;
        let mut tail = String::new();
        reader.read_line(&mut tail)?;
        let value = String::from_utf8_lossy(&buf).replace('\\', "\\\\").replace('"', "\\\"");
        line = format!("{}\"{}\"{}", &line[..open], value, tail.trim_end_matches(['\r', '\n']));
    }
}

/// What a `...With` trigger's needle is looked for in: the arguments, plus the
/// literal an APPEND carries. The needle may sit in the message itself (a
/// Subject line), which is the only way to fault ONE message's upload on a
/// server the whole e2e run shares.
fn fault_haystack(args: &str, literal: &[u8]) -> String {
    if literal.is_empty() {
        args.to_string()
    } else {
        format!("{} {}", args, String::from_utf8_lossy(literal))
    }
}

fn match_faults(
    faults: &[Fault],
    name: &str,
    args: &str,
    counts: &Arc<Mutex<HashMap<String, usize>>>,
) -> Vec<Action> {
    let args = args.to_uppercase();
    let (n, nth_with_counts) = {
        let mut c = counts.lock().unwrap();
        let n = {
            let count = c.entry(name.to_string()).or_insert(0);
            *count += 1;
            *count
        };
        let mut nth_with_counts = HashMap::new();
        for fault in faults {
            let Trigger::OnNthCommandWith(cmd, needle, _) = &fault.trigger else { continue };
            if cmd != name || !args.contains(needle) { continue }
            let key = format!("{name}\0{needle}");
            if nth_with_counts.contains_key(&key) { continue }
            let count = c.entry(key.clone()).or_insert(0);
            *count += 1;
            nth_with_counts.insert(key, *count);
        }
        (n, nth_with_counts)
    };
    faults
        .iter()
        .filter(|f| match &f.trigger {
            Trigger::OnCommand(c) => c == name,
            Trigger::OnNthCommand(c, k) => c == name && *k == n,
            Trigger::OnConnect | Trigger::OnNthConnect(_) => false,
            Trigger::OnCommandWith(c, needle) => {
                c == name && args.contains(needle.as_str())
            }
            Trigger::OnNthCommandWith(c, needle, k) => {
                c == name
                    && args.contains(needle.as_str())
                    && nth_with_counts.get(&format!("{name}\0{needle}")) == Some(k)
            }
        })
        .map(|f| f.action.clone())
        .collect()
}

// ── response serialization + fault shaping ──────────────────────────────────

fn serialize(cmd: &Command, response: Response, actions: &[Action]) -> Vec<u8> {
    // RespondRaw replaces everything.
    if let Some(Action::RespondRaw(raw)) = actions
        .iter()
        .find(|a| matches!(a, Action::RespondRaw(_)))
    {
        return raw.replace("{tag}", &cmd.tag).replace("\\r\\n", "\r\n").into_bytes();
    }

    // Same, for a reply that is not valid UTF-8. Only `{tag}` is substituted:
    // the caller writes real CRLF bytes.
    if let Some(Action::RespondRawBytes(raw)) = actions
        .iter()
        .find(|a| matches!(a, Action::RespondRawBytes(_)))
    {
        return replace_bytes(raw, b"{tag}", cmd.tag.as_bytes());
    }

    let (mut status, mut text) = response.tagged;
    let mut untagged = response.untagged;

    if let Some(Action::Respond(s, t)) = actions.iter().find(|a| matches!(a, Action::Respond(_, _)))
    {
        status = s.clone();
        text = t.clone();
        untagged.clear();
    }

    // CorruptFetchItem: one FETCH item the decoder cannot parse. Before
    // InjectUntagged, which prepends and would shift the index the test named.
    if let Some(Action::CorruptFetchItem(n)) = actions
        .iter()
        .find(|a| matches!(a, Action::CorruptFetchItem(_)))
    {
        if cmd.name == "FETCH" {
            if let Some(line) = untagged.get_mut(n.saturating_sub(1)) {
                *line = b"* 999 FETCH (UID notanumber FLAGS ())".to_vec();
            }
        }
    }

    // PoisonFetchUid: the item for one UID becomes a line the strict grammar
    // cannot read. The lenient read yields an EMPTY row for it (a list that did
    // not close keeps nothing, not even the UID); the seq and UID it still
    // carries are what the parser's warn line names.
    // `cmd.name` is "FETCH" for `UID FETCH` too, so both shapes are covered.
    if let Some(Action::PoisonFetchUid(uid)) = actions
        .iter()
        .find(|a| matches!(a, Action::PoisonFetchUid(_)))
    {
        if cmd.name == "FETCH" {
            for line in untagged.iter_mut() {
                let Some(seq) = fetch_seq_of(line, *uid) else { continue };
                // INTERNALDATE wants a quoted date; a bare atom is unparseable
                // for imap-proto, patched or not. The header literal behind it
                // holds a `)` and CRLFs so the lenient read has to step over
                // it, exactly as a real header page would.
                *line = format!(
                    "* {} FETCH (UID {} FLAGS () INTERNALDATE notadate BODY[HEADER.FIELDS (REFERENCES)] {{17}}\r\nReferences: )\r\n\r\n)",
                    seq, uid
                )
                .into_bytes();
            }
        }
    }

    // InjectUntagged: a well-formed extra line before the data.
    for a in actions {
        if let Action::InjectUntagged(l) = a {
            untagged.insert(0, l.clone().into_bytes());
        }
    }

    // InjectMidLine: splice INTO the first data line, no CRLF break.
    // This is the Purelymail keepalive shape.
    if let Some(Action::InjectMidLine(inject)) =
        actions.iter().find(|a| matches!(a, Action::InjectMidLine(_)))
    {
        if let Some(first) = untagged.first_mut() {
            let at = first.len() / 2;
            let at = (at..first.len())
                .find(|i| first[*i] == b' ')
                .unwrap_or(first.len());
            let mut spliced = first[..at].to_vec();
            spliced.extend_from_slice(inject.as_bytes());
            spliced.extend_from_slice(&first[at..]);
            *first = spliced;
        }
    }

    let mut buf = Vec::new();
    for line in untagged {
        buf.extend_from_slice(&line);
        buf.extend_from_slice(b"\r\n");
    }
    buf.extend_from_slice(format!("{} {} {}\r\n", cmd.tag, status, text).as_bytes());
    buf
}

/// `* <seq> FETCH (... UID <uid> ...)` → `seq`, when this line carries that UID.
fn fetch_seq_of(line: &[u8], uid: u32) -> Option<u32> {
    let text = String::from_utf8_lossy(line);
    let seq: u32 = text
        .strip_prefix("* ")?
        .split_once(" FETCH")?
        .0
        .parse()
        .ok()?;
    let needle = format!("UID {}", uid);
    let at = text.find(&needle)?;
    // "UID 2" must not match "UID 21".
    let after = text[at + needle.len()..].chars().next();
    if after.is_some_and(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(seq)
}

fn replace_bytes(haystack: &[u8], needle: &[u8], with: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(haystack.len());
    let mut i = 0;
    while i < haystack.len() {
        if haystack[i..].starts_with(needle) {
            out.extend_from_slice(with);
            i += needle.len();
        } else {
            out.push(haystack[i]);
            i += 1;
        }
    }
    out
}

fn emit(out: &mut TcpStream, bytes: &[u8], actions: &[Action]) -> std::io::Result<()> {
    if let Some(Action::TruncateResponse(n) | Action::StallMidResponse(n)) = actions
        .iter()
        .find(|a| matches!(a, Action::TruncateResponse(_) | Action::StallMidResponse(_)))
    {
        out.write_all(&bytes[..(*n).min(bytes.len())])?;
        return out.flush();
    }

    if let Some(Action::SplitWrites(chunk)) =
        actions.iter().find(|a| matches!(a, Action::SplitWrites(_)))
    {
        let chunk = (*chunk).max(1);
        for part in bytes.chunks(chunk) {
            out.write_all(part)?;
            out.flush()?;
            std::thread::sleep(Duration::from_millis(1));
        }
        return Ok(());
    }

    out.write_all(bytes)?;
    out.flush()
}

fn write_line(out: &mut impl Write, line: &[u8]) -> std::io::Result<()> {
    out.write_all(line)?;
    out.write_all(b"\r\n")?;
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::{fault_haystack, idle_handshake, match_faults, Message, MockImap, Scenario, ServerState};
    use crate::scenario::{Action, Fault, Trigger};
    use std::collections::HashMap;
    use std::io::{self, BufRead, BufReader, Write};
    use std::sync::{Arc, Mutex};

    #[test]
    fn p4_nth_command_pause_stops_before_response() {
        let server = MockImap::start(Scenario::new());
        let mut pause = server.pause_command_nth("NOOP", 2);
        let mut stream = std::net::TcpStream::connect((server.host().as_str(), server.port())).unwrap();
        stream.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert!(line.starts_with("* OK"));
        stream.write_all(b"A1 NOOP\r\n").unwrap();
        line.clear();
        reader.read_line(&mut line).unwrap();
        assert!(line.starts_with("A1 OK"));
        stream.write_all(b"A2 NOOP\r\n").unwrap();
        assert!(pause.entered(std::time::Duration::from_secs(5)));
        reader.get_ref().set_read_timeout(Some(std::time::Duration::from_millis(100))).unwrap();
        line.clear();
        assert!(reader.read_line(&mut line).is_err(), "held command replied before release");
        reader.get_ref().set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
        pause.release();
        line.clear();
        reader.read_line(&mut line).unwrap();
        assert!(line.starts_with("A2 OK"));
    }

    #[test]
    fn p4_command_pause_drop_releases_server() {
        let server = MockImap::start(Scenario::new());
        let pause = server.pause_command("NOOP");
        let mut stream = std::net::TcpStream::connect((server.host().as_str(), server.port())).unwrap();
        stream.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        stream.write_all(b"A1 NOOP\r\n").unwrap();
        assert!(pause.entered(std::time::Duration::from_secs(5)));
        drop(pause);
        line.clear();
        reader.read_line(&mut line).unwrap();
        assert!(line.starts_with("A1 OK"));
    }

    #[test]
    fn idle_handshake_baseline_precedes_every_publication_change() {
        struct PublishMutation {
            bytes: Vec<u8>,
            state: Arc<Mutex<ServerState>>,
            flushes: usize,
        }
        impl Write for PublishMutation {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                self.bytes.extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                assert_eq!(self.bytes, b"+ idling\r\n");
                self.flushes += 1;
                assert_eq!(self.flushes, 1, "publish the continuation once");
                let mut state = self.state.try_lock().expect("do not hold state while publishing");
                let mb = state.find_mut("INBOX").unwrap();
                mb.add(Message::new(mb.uid_next, "Subject: new\r\n\r\nbody"));
                mb.highest_modseq += 1;
                let modseq = mb.highest_modseq;
                let message = mb.by_uid_mut(1).unwrap();
                message.flags.push("\\Seen".to_string());
                message.modseq = modseq;
                state.idle_drops += 1;
                Ok(())
            }
        }
        let state = Arc::new(Mutex::new(ServerState {
            mailboxes: vec![crate::state::synthetic_mailbox("INBOX", 2)],
            ..ServerState::default()
        }));
        let snapshot = || {
            let state = state.lock().unwrap();
            let mb = state.find("INBOX").unwrap();
            (mb.messages.len(), mb.highest_modseq, state.idle_drops)
        };
        let original = snapshot();
        assert_eq!(original.0, 2);
        let mut writer = PublishMutation { bytes: Vec::new(), state: Arc::clone(&state), flushes: 0 };

        let baseline = idle_handshake(&mut writer, snapshot).unwrap();

        assert_eq!(writer.bytes, b"+ idling\r\n");
        assert_eq!(writer.flushes, 1);
        let current = snapshot();
        assert_eq!(current.0, 3);
        assert!(current.1 > original.1);
        assert_eq!(current.2, original.2 + 1);
        assert_eq!(baseline, original, "publication must not absorb new mail, flag changes or an idle drop");
    }

    #[test]
    fn nth_command_with_counts_only_matching_arguments() {
        let faults = [Fault {
            trigger: Trigger::OnNthCommandWith("SEARCH".into(), "RETRY-ONCE".into(), 2),
            action: Action::DropConnection,
        }];
        let counts = Arc::new(Mutex::new(HashMap::new()));

        assert!(match_faults(&faults, "SEARCH", "SUBJECT \"OTHER\"", &counts).is_empty());
        assert!(match_faults(&faults, "SEARCH", "SUBJECT \"RETRY-ONCE\"", &counts).is_empty());
        assert_eq!(
            match_faults(&faults, "SEARCH", "SUBJECT \"RETRY-ONCE\"", &counts),
            vec![Action::DropConnection],
        );
        assert!(match_faults(&faults, "SEARCH", "SUBJECT \"RETRY-ONCE\"", &counts).is_empty());
    }

    /// An APPEND is matched on the message it carries, not only its args.
    #[test]
    fn append_is_matched_on_its_literal() {
        let slow = Action::Delay(std::time::Duration::from_secs(1));
        let faults = [Fault { trigger: Trigger::with("APPEND", "slow-append-7"), action: slow.clone() }];
        let counts = Arc::new(Mutex::new(HashMap::new()));
        let args = "\"Sent\" (\\Seen) {40}";
        let other = fault_haystack(args, b"Subject: other\r\n\r\nbody");
        assert!(match_faults(&faults, "APPEND", &other, &counts).is_empty());
        let ours = fault_haystack(args, b"Subject: Re: x slow-append-7\r\n\r\nbody");
        assert_eq!(match_faults(&faults, "APPEND", &ours, &counts), vec![slow]);
    }
}
