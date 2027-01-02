//! Splitting an mbox file into messages, streamed one at a time. Shared by
//! the daemon's MBOX import and the Thunderbird reader in `mail_import`.

use std::io::BufRead;

/// Whether `head` (the first 64 KiB of a file) reads as an mbox: it holds an
/// mbox `From ` envelope line, at the start or after a blank line, the same
/// rule `for_each_mbox_span` splits on (so noise before the first envelope is
/// tolerated as it always was). An empty or blank file passes (it imports
/// nothing). The file extension is never trusted on its own: a renamed ZIP,
/// PDF, executable or a single .eml is refused here, before any import or
/// upload starts.
pub fn looks_like_mbox(head: &[u8]) -> bool {
    let head = head.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(head);
    if head.iter().all(|b| matches!(b, b'\r' | b'\n')) {
        return true;
    }
    let mut prev_blank = true;
    for line in head.split(|&b| b == b'\n') {
        if prev_blank && line.starts_with(b"From ") {
            return true;
        }
        prev_blank = line.is_empty() || line == b"\r";
    }
    false
}

/// `From `, or one already escaped (`>From `, `>>From `).
pub fn is_from_line(line: &[u8]) -> bool {
    line.iter().position(|b| *b != b'>').is_some_and(|at| line[at..].starts_with(b"From "))
}

/// Takes one ">" off each escaped "From " line when importing mbox.
pub fn mbox_unescape_from(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    for line in raw.split(|&b| b == b'\n') {
        if line.starts_with(b">") && is_from_line(line) {
            out.extend_from_slice(&line[1..]);
        } else {
            out.extend_from_slice(line);
        }
        out.push(b'\n');
    }
    if raw.last() != Some(&b'\n') && out.last() == Some(&b'\n') {
        out.pop();
    }
    out
}

/// Stream an mbox one message at a time, so peak memory is one message and
/// never the file (a 55 GB Google Takeout mbox used to be read whole and
/// run the machine out of memory). A message starts at a "From " line at
/// file start or right after a blank line (`\n` or `\r\n`); its trailing
/// CR/LF is trimmed. `f` gets each message and the offset it ends at (where
/// the next one starts), and returns `false` to stop early.
pub fn for_each_mbox_message(r: impl BufRead, mut f: impl FnMut(&[u8], u64) -> bool) -> std::io::Result<()> {
    for_each_mbox_span(r, 0, |msg, span| f(msg, span.end))
}

/// Where one message sits in the file: from its `From ` line (`start`) to
/// the next message's `From ` line, or the end of the file (`end`). A job
/// that stops after a message goes on reading at its `end`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub start: u64,
    pub end: u64,
}

/// `for_each_mbox_message` with each message's place in the file. `r`
/// stands at byte `from` of it (a file seeked there), and the first line
/// read counts as a message boundary: a checkpoint is always one.
pub fn for_each_mbox_span(mut r: impl BufRead, from: u64, mut f: impl FnMut(&[u8], Span) -> bool) -> std::io::Result<()> {
    let mut line = Vec::new();
    let mut msg = Vec::new();
    // The current message's start, while in one.
    let mut start: Option<u64> = None;
    let mut prev_blank = true;
    let mut pos = from;
    let mut flush = |msg: &mut Vec<u8>, span: Span| -> bool {
        while matches!(msg.last(), Some(b'\n' | b'\r')) {
            msg.pop();
        }
        let go_on = msg.is_empty() || f(msg, span);
        msg.clear();
        go_on
    };
    loop {
        line.clear();
        let n = r.read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        let at = pos;
        pos += n as u64;
        if prev_blank && line.starts_with(b"From ") {
            if let Some(begun) = start {
                if !flush(&mut msg, Span { start: begun, end: at }) {
                    return Ok(());
                }
            }
            start = Some(at);
            prev_blank = false;
            continue;
        }
        prev_blank = line == b"\n" || line == b"\r\n";
        if start.is_some() {
            msg.extend_from_slice(&line);
        }
    }
    if let Some(begun) = start {
        flush(&mut msg, Span { start: begun, end: pos });
    }
    Ok(())
}

