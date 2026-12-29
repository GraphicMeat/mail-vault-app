//! Attachment downloads into the cache dir: `mobile.attachment.fetch/cancel/local/lease/release`.
//!
//! A part is streamed in [`CHUNK`]-byte range fetches (`BODY.PEEK[section]<offset.len>`, so
//! opening never sets `\Seen`) to `<cache_dir>/att/<hash>.part`, its transfer encoding undone as
//! it arrives ([`StreamDecoder`]: base64 quads and quoted-printable escapes and soft breaks may straddle
//! two chunks). Once the server sends a short slice the file is whole: it is fsynced and renamed
//! to `<hash>`, and only then does `mobile.attachment.local` see it. `<hash>` is a SHA-256 of
//! account, folder, the folder's UIDVALIDITY, uid and section, so a UIDVALIDITY change never
//! serves another message's file. Attachment bytes never cross the RPC bridge (the page gets a
//! path) and never enter `mobile.db`.
//!
//! Resume: after every chunk the `.part` is synced and `<hash>.part.meta` (tmp file + rename)
//! records the raw (transfer-encoded) offset the decoded bytes on disk end at and their length. A
//! decoder holds back at most an unfinished base64 quad or quoted-printable escape or whitespace
//! run; the recorded offset is where that held-back tail starts, so a resume begins with an empty
//! decoder. The next fetch of the part truncates the `.part` to the recorded length (a kill may
//! have left more) and goes on from the recorded offset; a `.part` shorter than that, a meta that
//! does not read, or one for another UIDVALIDITY or encoding starts over.
//!
//! Each download runs on a thread of its own (background QoS), never on the RPC thread, and never
//! waits on another account's downloads. One account runs at most [`PER_ACCOUNT`] at once (each
//! is a sign-in of its own, and servers refuse past 10-15 connections); the rest of that account's
//! wait their turn. `fetch` returns `{jobId}` at once, and a second fetch of a part that is running
//! returns the same job, unless that one has gone [`STUCK_AFTER`] without a byte: then a fresh one
//! takes over, so a dead connection never holds a part for good. Finished files form an LRU of at most [`CACHE_CAP`] bytes by
//! modification time, which `local` and `lease` bump; a leased file (open in the share sheet) is
//! never evicted, and a lease lapses after [`LEASE_TTL`] so a share sheet that crashed cannot pin
//! a file forever.
//!
//! Cleanup on open: a `.part` with no `.part.meta`, or whose meta was last written more than
//! [`STALE_PART`] ago, is deleted with its meta; so are a meta without its `.part` and leftover
//! `.tmp` files.
//!
//! Offline attachments (`offline.rs`): a download pass ([`prefetch`]) fetches the attachments of
//! the messages in the account's offline window, up to 10 MB each, when the network is not
//! metered, into `<data_dir>/offline/att/<account hash>/<hash>` the same way (resumable, the same
//! names). That directory is never purged by the OS nor evicted here: it follows the window (a
//! file whose message left it is no longer looked up, and the account's directory goes with the
//! account). `local` and compose look there first, then in the cache. `mobile.message.inlineImages`
//! hands the viewer the `cid:` images of a message as `data:` URLs from either place.

use crate::db::{lock, Engine, Shared};
use crate::events::{ATTACHMENT_DONE, ATTACHMENT_FAILED, ATTACHMENT_PROGRESS};
use crate::rpc::{parse, RpcError};
use crate::backend::{Backend, FolderRow};
use crate::sync::{not_closing, Fail};
use mailvault_core::mime_decode::StreamDecoder;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime};

/// Raw (transfer-encoded) octets per range fetch.
pub(crate) const CHUNK: u32 = 256 * 1024;
/// Most bytes of finished files kept.
pub(crate) const CACHE_CAP: u64 = 500 * 1024 * 1024;
/// How long a lease protects a file without a release.
pub(crate) const LEASE_TTL: Duration = Duration::from_secs(10 * 60);
/// A `.part` whose meta was not written for this long is not resumed: it is deleted on open.
pub(crate) const STALE_PART: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Downloads of one account that run at once.
const PER_ACCOUNT: usize = 3;
/// A running download that wrote nothing for this long is given up for a fresh one.
const STUCK_AFTER: Duration = Duration::from_secs(60);
/// Inline image tokens kept for the shell's `mvpart:` handler (oldest dropped first).
const KEEP_TOKENS: usize = 1024;
pub(crate) const DIR: &str = "att";
const PART: &str = ".part";
const META: &str = ".part.meta";
const TMP: &str = ".tmp";

// ── Identity ────────────────────────────────────────────────────────────────

/// One part of one message: what a job downloads and what `local` looks up.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PartKey {
    account_id: String,
    folder: String,
    uid: u32,
    section: String,
}

/// The cache file name of a part under the folder's UIDVALIDITY: 64 hex digits. Each field is
/// length-prefixed, so no folder name can make two keys collide.
fn file_name(k: &PartKey, uid_validity: i64) -> String {
    let mut h = Sha256::new();
    h.update(b"mv-attachment-v1");
    for field in [k.account_id.as_bytes(), k.folder.as_bytes(), k.section.as_bytes()] {
        h.update((field.len() as u64).to_le_bytes());
        h.update(field);
    }
    h.update(uid_validity.to_le_bytes());
    h.update(k.uid.to_le_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn is_final_name(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// An IMAP part: `1.2` and the like, dot-separated positive numbers, which is all core will send.
/// A Graph part is the attachment's id, a JMAP part its partId (`graph`): an opaque token of the characters Graph ids use
/// (base64 and URL-safe base64), at most 1024 of them, never only dots (a dot segment in the
/// request URL would climb out of the attachment). `name_of` also wants it among the message's
/// listed attachments.
pub(crate) fn valid_section(s: &str, graph: bool) -> bool {
    if crate::smime::is_sealed(s) {
        return true;
    }
    if graph {
        !s.is_empty()
            && s.len() <= 1024
            && !s.bytes().all(|b| b == b'.')
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'+' | b'/' | b'=' | b'.'))
    } else {
        !s.is_empty() && s.split('.').all(|n| n.parse::<u32>().is_ok_and(|n| n > 0))
    }
}

// ── The job table ───────────────────────────────────────────────

/// A running download: its thread holds the rest.
struct Job {
    cancel: Arc<AtomicBool>,
    /// When it started, or last made progress.
    alive: Arc<Mutex<Instant>>,
}

struct Lease {
    name: String,
    until: Instant,
}

#[derive(Default)]
struct Table {
    next_job: u64,
    next_lease: u64,
    /// Jobs running, by id.
    jobs: HashMap<u64, Job>,
    by_key: HashMap<PartKey, u64>,
    /// Downloads running now, by account (the waiting ones are not counted).
    running: HashMap<String, usize>,
    stop: bool,
    leases: HashMap<u64, Lease>,
}

impl Table {
    /// Names under a live lease; lapsed leases are dropped.
    fn leased(&mut self) -> HashSet<String> {
        let now = Instant::now();
        self.leases.retain(|_, l| l.until > now);
        self.leases.values().map(|l| l.name.clone()).collect()
    }
}

struct State {
    dir: PathBuf,
    table: Mutex<Table>,
    cv: Condvar,
    /// Inline image tokens (`mobile.message.inlineImages` `pending`): token -> the part and its
    /// image type, oldest first.
    tokens: Mutex<VecDeque<(String, PartKey, String)>>,
    /// Tests: the largest buffer one job held (raw chunk in, decoded bytes out).
    peak_buffer: AtomicU64,
    /// Unit tests: the cap and the lease lifetime, in place of [`CACHE_CAP`] and [`LEASE_TTL`].
    #[cfg(test)]
    cap: AtomicU64,
    #[cfg(test)]
    lease_ttl_ms: AtomicU64,
    /// Unit tests: runs with the job id after the finished `.part` is synced, before the rename.
    #[cfg(test)]
    before_finish: Mutex<Option<Box<dyn Fn(u64) + Send>>>,
    /// Unit tests: runs in an eviction pass after the scan, before the first delete.
    #[cfg(test)]
    after_scan: Mutex<Option<Box<dyn Fn() + Send>>>,
}

impl State {
    fn cap(&self) -> u64 {
        #[cfg(test)]
        {
            self.cap.load(Ordering::SeqCst)
        }
        #[cfg(not(test))]
        {
            CACHE_CAP
        }
    }

    fn lease_ttl(&self) -> Duration {
        #[cfg(test)]
        {
            Duration::from_millis(self.lease_ttl_ms.load(Ordering::SeqCst))
        }
        #[cfg(not(test))]
        {
            LEASE_TTL
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    fn with_suffix(&self, name: &str, suffix: &str) -> PathBuf {
        self.dir.join(format!("{name}{suffix}"))
    }
}

/// The engine's attachment downloads. Worker threads start with the first fetch.
pub(crate) struct Attachments {
    state: Arc<State>,
}

impl State {
    fn new(dir: PathBuf) -> State {
        State {
            dir,
            table: Mutex::new(Table::default()),
            cv: Condvar::new(),
            tokens: Mutex::new(VecDeque::new()),
            peak_buffer: AtomicU64::new(0),
            #[cfg(test)]
            cap: AtomicU64::new(CACHE_CAP),
            #[cfg(test)]
            lease_ttl_ms: AtomicU64::new(LEASE_TTL.as_millis() as u64),
            #[cfg(test)]
            before_finish: Mutex::new(None),
            #[cfg(test)]
            after_scan: Mutex::new(None),
        }
    }
}

impl Attachments {
    /// `<cache_dir>/att`, created if missing, with partial files that can no longer resume removed.
    /// `<cache>/att`: where a file the share sheet may take is written (`transfer_export.rs`).
    pub(crate) fn dir(&self) -> &Path {
        &self.state.dir
    }

    pub(crate) fn open(cache_dir: &Path) -> Attachments {
        let dir = cache_dir.join(DIR);
        let _ = fs::create_dir_all(&dir);
        cleanup(&dir, STALE_PART);
        Attachments { state: Arc::new(State::new(dir)) }
    }

    /// Refuses new downloads; a running one stops before its next write. Does not wait.
    pub(crate) fn stop(&self) {
        lock(&self.state.table).stop = true;
        self.state.cv.notify_all();
    }

    pub(crate) fn peak_buffer(&self) -> u64 {
        self.state.peak_buffer.load(Ordering::SeqCst)
    }

    /// Starts a download of `key` (file `name`) on a thread of its own unless one is running; its
    /// job id.
    fn enqueue(&self, shared: &Arc<Shared>, key: PartKey, name: String, uid_validity: i64) -> Result<u64, String> {
        let mut t = lock(&self.state.table);
        if t.stop {
            return Err("the engine is closing".into());
        }
        if let Some(id) = t.by_key.get(&key).copied() {
            let stuck = t.jobs.get(&id).is_some_and(|j| lock(&j.alive).elapsed() >= STUCK_AFTER);
            if !stuck {
                return Ok(id);
            }
            // Its connection died without a word: it is cancelled (it stops if it ever wakes) and
            // a fresh download takes the part.
            if let Some(j) = t.jobs.get(&id) {
                j.cancel.store(true, Ordering::SeqCst);
            }
            t.by_key.remove(&key);
        }
        t.next_job += 1;
        let id = t.next_job;
        let cancel = Arc::new(AtomicBool::new(false));
        let alive = Arc::new(Mutex::new(Instant::now()));
        let (state, shared) = (Arc::clone(&self.state), Arc::clone(shared));
        let job = (key.clone(), name, Arc::clone(&cancel), Arc::clone(&alive));
        std::thread::Builder::new()
            .name(format!("mv-engine-att-{id}"))
            .spawn(move || run_job(state, shared, id, job.0, job.1, uid_validity, job.2, job.3))
            .map_err(|e| format!("attachment download: {e}"))?;
        t.by_key.insert(key, id);
        t.jobs.insert(id, Job { cancel, alive });
        Ok(id)
    }

    /// Waits until job `id` ended or `deadline` passed; true when it ended.
    pub(crate) fn wait_job(&self, id: u64, deadline: Instant) -> bool {
        let mut t = lock(&self.state.table);
        loop {
            if !t.jobs.contains_key(&id) {
                return true;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() || t.stop {
                return false;
            }
            t = self.state.cv.wait_timeout(t, left).unwrap_or_else(|p| p.into_inner()).0;
        }
    }

    /// A new token for an inline image part (`mime` its image type).
    fn mint_token(&self, key: PartKey, mime: String) -> String {
        let token = format!("{}{}", crate::compose::random_hex(), crate::compose::random_hex());
        let mut tokens = lock(&self.state.tokens);
        tokens.push_back((token.clone(), key, mime));
        while tokens.len() > KEEP_TOKENS {
            tokens.pop_front();
        }
        token
    }

    fn token(&self, token: &str) -> Option<(PartKey, String)> {
        lock(&self.state.tokens).iter().find(|(t, _, _)| t == token).map(|(_, k, m)| (k.clone(), m.clone()))
    }
}

/// One download, on its own thread: runs it, takes it off the table, then says how it ended.
#[allow(clippy::too_many_arguments)]
fn run_job(state: Arc<State>, shared: Arc<Shared>, id: u64, key: PartKey, name: String, uid_validity: i64, cancel: Arc<AtomicBool>, alive: Arc<Mutex<Instant>>) {
    crate::sync::background_qos();
    // Its account's turn: other accounts' downloads never count here.
    {
        let mut t = lock(&state.table);
        while !t.stop && !cancel.load(Ordering::SeqCst) && t.running.get(&key.account_id).copied().unwrap_or(0) >= PER_ACCOUNT {
            // Waiting for a turn is not being stuck.
            *lock(&alive) = Instant::now();
            t = state.cv.wait_timeout(t, Duration::from_secs(10)).unwrap_or_else(|p| p.into_inner()).0;
        }
        *t.running.entry(key.account_id.clone()).or_default() += 1;
    }
    *lock(&alive) = Instant::now();
    let end = run(&state, &shared, id, &key, &name, uid_validity, &cancel);
    // Off the table before the event, so a fetch after `done` starts afresh and a cancel after
    // `failed` reports nothing to cancel. A job a fresh one replaced leaves the part to it.
    {
        let mut t = lock(&state.table);
        t.jobs.remove(&id);
        if t.by_key.get(&key) == Some(&id) {
            t.by_key.remove(&key);
        }
        if let Some(n) = t.running.get_mut(&key.account_id) {
            *n = n.saturating_sub(1);
        }
    }
    state.cv.notify_all();
    if matches!(end, End::Done(_)) {
        crate::search::attachment_ready(&shared, &key.account_id, &key.folder, key.uid, &key.section);
    }
    match end {
        End::Done(path) => shared.emit(ATTACHMENT_DONE, json!({ "jobId": id, "path": path.to_string_lossy() })),
        End::Failed(code) => shared.emit(ATTACHMENT_FAILED, json!({ "jobId": id, "code": code })),
        End::Closing => {}
    }
}

// ── One download ────────────────────────────────────────────────────────────

enum End {
    Done(PathBuf),
    Failed(&'static str),
    Closing,
}

/// Why a download stopped before the end.
enum Stop {
    Fail(Fail),
    /// The uid, the part or the folder's UIDVALIDITY is not what was asked for.
    Gone,
    Cancelled,
    /// A slice came back short before the part's reported size and the server still had bytes
    /// after it: the end cannot be trusted, so the file is not finished.
    Short { at: u64, total: u64 },
    Io(io::Error),
    /// The part is already among the offline files (here).
    Offline(PathBuf),
}

impl From<Fail> for Stop {
    fn from(f: Fail) -> Self {
        Stop::Fail(f)
    }
}

impl From<String> for Stop {
    fn from(msg: String) -> Self {
        Stop::Fail(Fail::from(msg))
    }
}

impl From<io::Error> for Stop {
    fn from(e: io::Error) -> Self {
        Stop::Io(e)
    }
}

/// What `<hash>.part.meta` holds: where the decoded bytes on disk end, in raw and decoded octets.
#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Meta {
    uid_validity: i64,
    encoding: String,
    raw_offset: u64,
    decoded_len: u64,
}

fn run(state: &State, shared: &Shared, id: u64, key: &PartKey, name: &str, uid_validity: i64, cancel: &AtomicBool) -> End {
    let final_path = state.path(name);
    let cancel = &|| cancel.load(Ordering::SeqCst);
    let out = (|| -> Result<(), Stop> {
        // A job cancelled before it started ends before any network work.
        checkpoint(shared, cancel)?;
        if let Some(found) = offline_file(shared, &key.account_id, name) {
            // The download pass has it.
            return Err(Stop::Offline(found));
        }
        if final_path.is_file() {
            // Another job (or an earlier run) finished it.
            touch(&final_path)?;
            return Ok(());
        }
        let mut backend = crate::archive::open_for(shared, &key.account_id, &key.folder, key.uid)?;
        let out = download(state, shared, backend.as_mut(), id, key, name, uid_validity, cancel);
        // Signs out.
        drop(backend);
        out
    })();
    match out {
        Ok(()) => {
            evict(state, name);
            End::Done(final_path)
        }
        Err(Stop::Offline(path)) => End::Done(path),
        Err(Stop::Fail(Fail::Closing)) => End::Closing,
        Err(Stop::Fail(Fail::Gone)) | Err(Stop::Gone) => {
            crate::archive::lost(shared, &key.account_id, &key.folder, key.uid);
            remove_partial(state, name);
            End::Failed("GONE")
        }
        Err(Stop::Cancelled) => {
            remove_partial(state, name);
            End::Failed("CANCELLED")
        }
        Err(Stop::Fail(Fail::Code(code, why))) => {
            shared.log(&format!("[attachment] {} {} {} {}: {} {}", key.account_id, key.folder, key.uid, key.section, code.as_str(), why));
            End::Failed(code.as_str())
        }
        Err(Stop::Short { at, total }) => {
            shared.log(&format!(
                "[attachment] {} {} {} {}: short slice at {at} of {total}, but the part goes on",
                key.account_id, key.folder, key.uid, key.section
            ));
            End::Failed("INVALID")
        }
        Err(Stop::Io(e)) => {
            shared.log(&format!("[attachment] {} {} {} {}: io {}", key.account_id, key.folder, key.uid, key.section, e));
            End::Failed("INVALID")
        }
    }
}

/// Stops the job when the engine closed or the job was cancelled: checked after every network
/// return and before every file write, so a job that outlives its engine never writes again.
fn checkpoint(shared: &Shared, cancel: &dyn Fn() -> bool) -> Result<(), Stop> {
    not_closing(shared)?;
    if cancel() {
        return Err(Stop::Cancelled);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn download(
    state: &State,
    shared: &Shared,
    backend: &mut dyn Backend,
    id: u64,
    key: &PartKey,
    name: &str,
    uid_validity: i64,
    cancel: &dyn Fn() -> bool,
) -> Result<(), Stop> {
    // Selects the folder, proves the uid is there under the same UIDVALIDITY and names the part's
    // encoding; every range fetch after it runs on this selection.
    let folder = FolderRow::new(&key.folder, Some(uid_validity));
    let mut inside;
    let backend = if crate::smime::is_sealed(&key.section) {
        inside = crate::smime::sealed(shared, backend, &folder, key.uid)?.ok_or(Stop::Gone)?;
        &mut inside as &mut dyn Backend
    } else {
        backend
    };
    let parts = backend.parts(&folder, key.uid)?;
    checkpoint(shared, cancel)?;
    let Some(parts) = parts else {
        return Err(Stop::Gone);
    };
    let Some(part) = parts.into_iter().find(|p| p.section == key.section) else {
        return Err(Stop::Gone);
    };
    let total = part.size as u64;
    let (part_path, meta_path) = (state.with_suffix(name, PART), state.with_suffix(name, META));
    let (mut file, mut meta) = resume(&part_path, &meta_path, uid_validity, &part.encoding)?;
    let mut decoder = StreamDecoder::new(&part.encoding);
    // Where the next range starts; `meta.raw_offset` lags it by what the decoder holds back.
    let mut offset = meta.raw_offset;
    let mut out = Vec::new();
    loop {
        let data = backend.part_range(&folder, key.uid, &key.section, offset, CHUNK)?;
        checkpoint(shared, cancel)?;
        let Some(data) = data else {
            return Err(Stop::Gone);
        };
        let last = data.len() < CHUNK as usize;
        let end_at = offset + data.len() as u64;
        if last && end_at < total {
            // Short before the size the server reported: a server may end a slice early. The end
            // is real only when the next offset has nothing.
            let probe = backend.part_range(&folder, key.uid, &key.section, end_at, CHUNK)?;
            checkpoint(shared, cancel)?;
            match probe {
                None => return Err(Stop::Gone),
                Some(p) if p.is_empty() => {}
                Some(_) => return Err(Stop::Short { at: end_at, total }),
            }
        }
        out.clear();
        decoder.feed(&data, &mut out);
        offset += data.len() as u64;
        if last {
            decoder.finish(&mut out);
        }
        state.peak_buffer.fetch_max(data.len().max(out.len()).max(decoder.held()) as u64, Ordering::SeqCst);
        drop(data);
        file.write_all(&out)?;
        meta.decoded_len += out.len() as u64;
        if last {
            file.sync_all()?;
            drop(file);
            #[cfg(test)]
            if let Some(hook) = lock(&state.before_finish).as_ref() {
                hook(id);
            }
            {
                // Under the table lock, which `cancel` also takes: a cancel lands either before
                // this (the job ends CANCELLED, no file) or after it (the job is already off the
                // table and the cancel answers false). Never a cancelled job that ends `done`.
                let mut t = lock(&state.table);
                if cancel() {
                    return Err(Stop::Cancelled);
                }
                fs::rename(&part_path, state.path(name))?;
                t.jobs.remove(&id);
                t.by_key.remove(key);
            }
            sync_dir(&state.dir);
            let _ = fs::remove_file(&meta_path);
            return Ok(());
        }
        // Data before meta: a meta never claims bytes the disk may not hold.
        file.sync_data()?;
        meta.raw_offset = offset - decoder.held() as u64;
        write_meta(&meta_path, &meta)?;
        // A download pass's (job 0) has nobody waiting on it.
        if id != 0 {
            shared.emit(ATTACHMENT_PROGRESS, json!({ "jobId": id, "received": offset, "total": total }));
            if let Some(j) = lock(&state.table).jobs.get(&id) {
                *lock(&j.alive) = Instant::now();
            }
        }
    }
}

/// Opens the `.part` to append to, resuming what its meta vouches for, else from scratch.
fn resume(part_path: &Path, meta_path: &Path, uid_validity: i64, encoding: &str) -> Result<(File, Meta), Stop> {
    let encoding = encoding.to_ascii_lowercase();
    let found: Option<Meta> = fs::read(meta_path).ok().and_then(|b| serde_json::from_slice(&b).ok());
    let on_disk = fs::metadata(part_path).map(|m| m.len()).ok();
    if let (Some(meta), Some(len)) = (found, on_disk) {
        if meta.uid_validity == uid_validity && meta.encoding == encoding && len >= meta.decoded_len {
            let file = OpenOptions::new().write(true).open(part_path)?;
            // A kill between the data write and the meta write leaves bytes the meta never vouched for.
            file.set_len(meta.decoded_len)?;
            let mut file = file;
            io::Seek::seek(&mut file, io::SeekFrom::End(0))?;
            return Ok((file, meta));
        }
    }
    let file = OpenOptions::new().write(true).create(true).truncate(true).open(part_path)?;
    let meta = Meta { uid_validity, encoding, raw_offset: 0, decoded_len: 0 };
    // A meta from the start, so the cleanup on open never mistakes a fresh `.part` for an orphan.
    write_meta(meta_path, &meta)?;
    Ok((file, meta))
}

fn write_meta(path: &Path, meta: &Meta) -> io::Result<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(TMP);
    let tmp = PathBuf::from(tmp);
    let bytes = serde_json::to_vec(meta).map_err(io::Error::other)?;
    {
        let mut f = File::create(&tmp)?;
        f.write_all(&bytes)?;
        f.sync_data()?;
    }
    fs::rename(&tmp, path)
}

/// Makes a rename durable where the platform allows it (not on Windows, where a directory cannot
/// be opened as a file).
fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(d) = File::open(dir) {
        let _ = d.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

fn remove_partial(state: &State, name: &str) {
    for suffix in [PART, META] {
        let _ = fs::remove_file(state.with_suffix(name, suffix));
    }
}

/// Stamps the file as just opened (its LRU position). Windows needs a handle opened for writing.
fn touch(path: &Path) -> io::Result<()> {
    OpenOptions::new().write(true).open(path)?.set_modified(SystemTime::now())
}

/// Deletes partial downloads that cannot resume: a `.part` without its meta or whose meta is older
/// than `stale`, a meta without its `.part`, and leftover tmp files.
fn cleanup(dir: &Path, stale: Duration) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let names: Vec<String> = rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    let now = SystemTime::now();
    let age = |p: &Path| fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| now.duration_since(t).ok());
    for n in &names {
        let path = dir.join(n);
        if n.ends_with(TMP) {
            let _ = fs::remove_file(&path);
        } else if let Some(base) = n.strip_suffix(META) {
            if !names.iter().any(|m| m.strip_suffix(PART) == Some(base)) {
                let _ = fs::remove_file(&path);
            }
        } else if let Some(base) = n.strip_suffix(PART) {
            let meta = dir.join(format!("{base}{META}"));
            let keep = meta.is_file() && age(&meta).is_some_and(|a| a < stale);
            if !keep {
                let _ = fs::remove_file(&path);
                let _ = fs::remove_file(&meta);
            }
        }
    }
}

/// Deletes the least recently opened finished files until the total is at most the cap, never
/// `keep` (the file just finished) and never a leased one.
fn evict(state: &State, keep: &str) -> usize {
    // The scan and the sort run without the table lock, so a foreground fetch or lease never
    // waits on a directory pass. Each delete takes the lock for that one file and re-checks the
    // leases there: a lease (taken under the lock after checking the file is there) either lands
    // first and the file is skipped, or finds the file gone.
    let Ok(rd) = fs::read_dir(&state.dir) else {
        return 0;
    };
    let mut files: Vec<(SystemTime, u64, String)> = rd
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if !is_final_name(&name) {
                return None;
            }
            let m = e.metadata().ok()?;
            Some((m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len(), name))
        })
        .collect();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    let cap = state.cap();
    if total <= cap {
        return 0;
    }
    files.sort();
    #[cfg(test)]
    if let Some(hook) = lock(&state.after_scan).as_ref() {
        hook();
    }
    let mut removed = 0;
    for (_, len, name) in files {
        if total <= cap {
            break;
        }
        if name == keep {
            continue;
        }
        let mut t = lock(&state.table);
        if t.leased().contains(&name) {
            continue;
        }
        if fs::remove_file(state.path(&name)).is_ok() {
            total -= len;
            removed += 1;
        }
        drop(t);
    }
    removed
}

// ── RPCs ────────────────────────────────────────────────────────────────────

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

/// The part's file name under the folder's stored UIDVALIDITY. `INVALID` for a bad section or a
/// folder the engine does not know; `Ok(None)` for a folder never selected (no UIDVALIDITY yet).
fn name_of(shared: &Shared, key: &PartKey) -> Result<Option<(String, i64)>, RpcError> {
    let kind: Option<String> = shared
        .read(|c| c.query_row("SELECT kind FROM accounts WHERE id = ?1", [&key.account_id], |r| r.get(0)).optional())
        .map_err(internal)?;
    // Graph and JMAP name a part by an opaque id (an attachment id, a JMAP partId).
    let graph = matches!(kind.as_deref(), Some("graph" | "jmap"));
    if !valid_section(&key.section, graph) {
        return Err(RpcError::Invalid(format!("not a part section: {}", key.section)));
    }
    if graph {
        // Only an attachment the message's body listed, and never a link (it has no bytes).
        let encoding: Option<String> = shared
            .read(|c| {
                c.query_row(
                    "SELECT encoding FROM attachments WHERE account_id = ?1 AND folder = ?2 AND uid = ?3 AND section = ?4",
                    (&key.account_id, &key.folder, key.uid as i64, &key.section),
                    |r| r.get::<_, Option<String>>(0),
                )
                .optional()
            })
            .map_err(internal)?
            .flatten();
        match encoding.as_deref() {
            None => return Err(RpcError::Invalid(format!("not an attachment of the message: {}", key.section))),
            Some(crate::backend::graph::LINK) => return Err(RpcError::Invalid("a link attachment has no bytes".into())),
            Some(_) => {}
        }
    }
    let row: Option<Option<i64>> = shared
        .read(|c| {
            c.query_row("SELECT uid_validity FROM folders WHERE account_id = ?1 AND path = ?2", (&key.account_id, &key.folder), |r| r.get(0))
                .optional()
        })
        .map_err(internal)?;
    let Some(validity) = row else {
        return Err(RpcError::Invalid("unknown folder".into()));
    };
    Ok(validity.map(|v| (file_name(key, v), v)))
}

/// `mobile.attachment.fetch {accountId, folder, uid, section}` -> `{jobId}`, at once. The job
/// ends with `mobile.attachment.done {jobId, path}` or `mobile.attachment.failed {jobId, code}`
/// and reports `mobile.attachment.progress {jobId, received, total}` on the way. A part already
/// queued or downloading answers with its running job.
pub(crate) fn fetch(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let key: PartKey = parse(params)?;
    let shared = engine.shared();
    let Some((name, validity)) = name_of(shared, &key)? else {
        return Err(RpcError::Invalid("the folder has not been synced".into()));
    };
    let id = engine.attachments().enqueue(shared, key, name, validity).map_err(RpcError::Internal)?;
    Ok(json!({ "jobId": id }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JobParams {
    job_id: u64,
}

/// `mobile.attachment.cancel {jobId}` -> `{cancelled}`: false when the job already ended. A
/// cancelled job deletes its `.part` and ends with `failed` `CANCELLED`.
pub(crate) fn cancel(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: JobParams = parse(params)?;
    let state = &engine.attachments().state;
    let found = match lock(&state.table).jobs.get(&p.job_id) {
        Some(j) => {
            j.cancel.store(true, Ordering::SeqCst);
            true
        }
        None => false,
    };
    // A job that has not reached the network yet sees the flag before any network work, and ends.
    Ok(json!({ "cancelled": found }))
}

/// `mobile.attachment.local {accountId, folder, uid, section}` -> `{path}`: the finished file, or
/// null when there is none (never fetched, still downloading, or purged: fetch again). A hit
/// counts as opening the file for the LRU.
pub(crate) fn local(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let key: PartKey = parse(params)?;
    let Some((name, _)) = name_of(engine.shared(), &key)? else {
        return Ok(json!({ "path": null }));
    };
    if let Some(found) = offline_file(engine.shared(), &key.account_id, &name) {
        return Ok(json!({ "path": found.to_string_lossy() }));
    }
    let path = engine.attachments().state.path(&name);
    match touch(&path) {
        Ok(()) => Ok(json!({ "path": path.to_string_lossy() })),
        Err(_) => Ok(json!({ "path": null })),
    }
}

/// The finished cache file of one part, if there is one (a hit counts as opening it for the
/// LRU). Compose copies a forwarded attachment from here.
pub(crate) fn cached_part(engine: &Engine, account_id: &str, folder: &str, uid: u32, section: &str) -> Option<PathBuf> {
    let key = PartKey { account_id: account_id.into(), folder: folder.into(), uid, section: section.into() };
    let (name, _) = name_of(engine.shared(), &key).ok()??;
    if let Some(found) = offline_file(engine.shared(), account_id, &name) {
        return Some(found);
    }
    let path = engine.attachments().state.path(&name);
    touch(&path).ok().map(|()| path)
}

/// The file name a part is downloaded under (in the cache or among the offline files), `None`
/// when it cannot have one (a link, a folder never selected). For the search index.
pub(crate) fn part_name(shared: &Shared, account_id: &str, folder: &str, uid: u32, section: &str) -> Option<String> {
    let key = PartKey { account_id: account_id.into(), folder: folder.into(), uid, section: section.into() };
    name_of(shared, &key).ok()?.map(|(name, _)| name)
}

/// The finished offline file `name` of `account`, if the download pass has it.
fn offline_file(shared: &Shared, account: &str, name: &str) -> Option<PathBuf> {
    let p = crate::offline::attachments_dir(shared, account)?.join(name);
    p.is_file().then_some(p)
}

/// A download pass (`sync.rs` `download_pass`, on an unmetered network): fetches the attachments
/// of the messages in `account`'s offline window that are at most
/// [`crate::offline::ATTACHMENT_PREFETCH_MAX`] each and not among the offline files yet, newest
/// message first, over the caller's signed-in `backend`, into the account's offline directory. A
/// link (Graph) has no bytes and is skipped. `stop` is asked between chunks: a cut download keeps
/// its `.part` and resumes on the next pass. One that fails for itself (gone, refused) waits
/// before it is tried again ([`crate::offline::attachment_failed`]); a network failure ends the
/// pass. Returns how many files were finished.
pub(crate) fn prefetch(shared: &Shared, backend: &mut dyn Backend, account: &str, stop: &dyn Fn() -> bool) -> Result<usize, Fail> {
    let Some(dir) = crate::offline::attachments_dir(shared, account) else {
        return Ok(0);
    };
    let rows = prefetch_rows(shared, account)?;
    if rows.is_empty() {
        return Ok(0);
    }
    // The account may have been removed since its rows were read: its directory is not made again.
    if !crate::offline::account_exists(shared, account) {
        return Err(Fail::Gone);
    }
    let _ = fs::create_dir_all(&dir);
    let state = State::new(dir);
    let mut done = 0;
    for (folder, validity, uid, section) in rows {
        let Some(validity) = validity else { continue };
        if stop() {
            break;
        }
        let key = PartKey { account_id: account.to_string(), folder, uid, section };
        let name = file_name(&key, validity);
        if state.path(&name).is_file() {
            continue;
        }
        let retry = (key.account_id.clone(), key.folder.clone(), key.uid, key.section.clone());
        if crate::offline::attachment_waits(shared, &retry) {
            continue;
        }
        not_closing(shared)?;
        let got = download(&state, shared, backend, 0, &key, &name, validity, stop);
        // Removed while the file came down: what this pass put back goes again.
        if !crate::offline::account_exists(shared, account) {
            let _ = fs::remove_dir_all(state.dir.as_path());
            return Err(Fail::Gone);
        }
        match got {
            Ok(()) => {
                done += 1;
                crate::search::attachment_ready(shared, account, &key.folder, key.uid, &key.section);
            }
            Err(Stop::Fail(Fail::Closing)) => return Err(Fail::Closing),
            Err(Stop::Fail(Fail::Gone)) => return Err(Fail::Gone),
            // Cut by `stop`: the `.part` stays for the next pass.
            Err(Stop::Cancelled) => break,
            Err(Stop::Fail(Fail::Code(code, why))) if code != crate::accounts::Code::Invalid => return Err(Fail::Code(code, why)),
            Err(_) => {
                remove_partial(&state, &name);
                crate::offline::attachment_failed(shared, retry);
            }
        }
    }
    Ok(done)
}

/// Deletes `account`'s offline files whose message is no longer on the phone (expunged, moved,
/// or beyond a window the user shrank; a Premium lapse removes no row, so it removes no file),
/// with partial downloads of such parts. Returns how many finished files went.
pub(crate) fn sweep_offline(shared: &Shared, account: &str) -> Result<usize, Fail> {
    let Some(dir) = crate::offline::attachments_dir(shared, account) else {
        return Ok(0);
    };
    let Ok(rd) = fs::read_dir(&dir) else { return Ok(0) };
    let rows: Vec<(String, i64, u32, String)> = shared.read(|c| {
        let mut st = c.prepare_cached(
            "SELECT a.folder, f.uid_validity, a.uid, a.section FROM attachments a
             JOIN messages m ON m.account_id = a.account_id AND m.folder = a.folder AND m.uid = a.uid
             JOIN folders f ON f.account_id = a.account_id AND f.path = a.folder
             WHERE a.account_id = ?1 AND f.uid_validity IS NOT NULL",
        )?;
        let rows = st.query_map([account], |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? as u32, r.get(3)?)))?.collect();
        rows
    })?;
    let keep: HashSet<String> = rows
        .into_iter()
        .map(|(folder, validity, uid, section)| file_name(&PartKey { account_id: account.to_string(), folder, uid, section }, validity))
        .collect();
    let mut removed = 0;
    for e in rd.filter_map(|e| e.ok()) {
        let name = e.file_name().to_string_lossy().into_owned();
        let base = name.strip_suffix(META).or_else(|| name.strip_suffix(PART)).unwrap_or(&name);
        if is_final_name(base) && !keep.contains(base) && fs::remove_file(e.path()).is_ok() && base == name {
            removed += 1;
        }
    }
    Ok(removed)
}

/// Whether some attachment [`prefetch`] would download for `account` is not among its offline
/// files yet (and not waiting for a retry).
pub(crate) fn prefetch_left(shared: &Shared, account: &str) -> bool {
    let Some(dir) = crate::offline::attachments_dir(shared, account) else {
        return false;
    };
    let Ok(rows) = prefetch_rows(shared, account) else { return false };
    rows.into_iter().any(|(folder, validity, uid, section)| {
        let Some(validity) = validity else { return false };
        let key = PartKey { account_id: account.to_string(), folder, uid, section };
        let retry = (key.account_id.clone(), key.folder.clone(), key.uid, key.section.clone());
        !dir.join(file_name(&key, validity)).is_file() && !crate::offline::attachment_waits(shared, &retry)
    })
}

/// The attachments of `account`'s offline window [`prefetch`] takes: `(folder, validity, uid,
/// section)`, newest message first.
fn prefetch_rows(shared: &Shared, account: &str) -> Result<Vec<(String, Option<i64>, u32, String)>, Fail> {
    let from = crate::offline::bounds(shared, account, crate::compose::now_ms()).fetch_from;
    let rows: Vec<(String, Option<i64>, u32, String)> = shared.read(|c| {
        let mut st = c.prepare_cached(
            "SELECT a.folder, f.uid_validity, a.uid, a.section FROM attachments a
             JOIN messages m ON m.account_id = a.account_id AND m.folder = a.folder AND m.uid = a.uid
             JOIN folders f ON f.account_id = a.account_id AND f.path = a.folder
             WHERE a.account_id = ?1 AND m.date_ms >= ?2 AND m.uid < 3221225472 AND m.out_of_window_ms IS NULL AND m.local_deleted IS NULL
               AND f.noselect = 0 AND a.size <= ?3 AND (a.encoding IS NULL OR a.encoding != ?4)
             ORDER BY m.date_ms DESC, m.uid DESC, a.section",
        )?;
        let rows = st
            .query_map((account, from, crate::offline::ATTACHMENT_PREFETCH_MAX as i64, crate::backend::graph::LINK), |r| {
                Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? as u32, r.get(3)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })?;
    Ok(rows)
}

/// Largest inline image handed to the viewer as a `data:` URL, and most bytes for one message.
const INLINE_MAX: u64 = 5 * 1024 * 1024;
const INLINE_TOTAL: u64 = 20 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InlineParams {
    account_id: String,
    folder: String,
    uid: u32,
}

/// A raster image type a `data:` URL may carry (never SVG).
fn inline_mime(mime: &str) -> Option<String> {
    let m = mime.trim().to_ascii_lowercase();
    let sub = m.strip_prefix("image/")?;
    (!sub.is_empty() && !sub.contains("svg") && sub.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'))).then_some(m)
}

/// `mobile.message.inlineImages {accountId, folder, uid}` -> `{images: {contentId: dataUrl},
/// missing: [section]}`: the message's inline images (parts with a Content-ID, a raster image
/// type) whose bytes are on the phone (offline files, else the cache), as `data:` URLs keyed by
/// the bare Content-ID (no angle brackets), for the viewer to put in place of their `cid:`
/// references; `missing` names the sections that are not on the phone yet (a tap's fetch brings
/// them). At most 5 MB per image and 20 MB per message.
pub(crate) fn inline_images(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    use base64::Engine as _;
    let p: InlineParams = parse(params)?;
    let rows: Vec<(String, String, i64, String)> = engine
        .read(|c| {
            let mut st = c.prepare_cached(
                "SELECT section, mime, size, content_id FROM attachments
                 WHERE account_id = ?1 AND folder = ?2 AND uid = ?3 AND content_id IS NOT NULL AND content_id != ''
                 ORDER BY section",
            )?;
            let rows = st.query_map((&p.account_id, &p.folder, p.uid as i64), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect();
            rows
        })
        .map_err(internal)?;
    let mut images = serde_json::Map::new();
    let mut pending = serde_json::Map::new();
    let mut missing = Vec::new();
    let mut total = 0u64;
    for (section, mime, size, cid) in rows {
        let Some(mime) = inline_mime(&mime) else { continue };
        let bare = cid.trim().trim_start_matches('<').trim_end_matches('>').to_string();
        if bare.is_empty() || images.contains_key(&bare) {
            continue;
        }
        let key = PartKey { account_id: p.account_id.clone(), folder: p.folder.clone(), uid: p.uid, section: section.clone() };
        let Ok(Some((name, _))) = name_of(engine.shared(), &key) else { continue };
        let found = offline_file(engine.shared(), &p.account_id, &name).or_else(|| {
            let c = engine.attachments().state.path(&name);
            c.is_file().then_some(c)
        });
        let Some(path) = found else {
            if (size.max(0) as u64) <= INLINE_MAX {
                pending.insert(bare, Value::String(engine.attachments().mint_token(key, mime)));
                missing.push(section);
            }
            continue;
        };
        let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(u64::MAX);
        if len > INLINE_MAX || total + len > INLINE_TOTAL {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else { continue };
        total += len;
        images.insert(bare, Value::String(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))));
    }
    Ok(json!({ "images": images, "pending": pending, "missing": missing }))
}

impl Engine {
    /// The bytes of the inline image a `mobile.message.inlineImages` `pending` token names, with
    /// its image type: the shell's `mvpart:` handler answers the mail frame with them, so each
    /// image loads in place on its own. Not on the phone yet, it is downloaded now (a running
    /// download of it is joined), waiting at most `wait`. `None` for a token the engine never gave
    /// (or dropped), a download that failed or ran out of time, or a part over 5 MB.
    pub fn inline_part(&self, token: &str, wait: Duration) -> Option<(String, Vec<u8>)> {
        let deadline = Instant::now() + wait;
        let (key, mime) = self.attachments().token(token)?;
        let shared = self.shared();
        let (name, validity) = name_of(shared, &key).ok()??;
        let local = || offline_file(shared, &key.account_id, &name).or_else(|| {
            let c = self.attachments().state.path(&name);
            c.is_file().then_some(c)
        });
        let path = match local() {
            Some(p) => p,
            None => {
                let id = self.attachments().enqueue(shared, key.clone(), name.clone(), validity).ok()?;
                if !self.attachments().wait_job(id, deadline) {
                    return None;
                }
                local()?
            }
        };
        if fs::metadata(&path).ok()?.len() > INLINE_MAX {
            return None;
        }
        Some((mime, fs::read(&path).ok()?))
    }
}

/// Perf-gate seed only: `bytes` as the finished cache file of one part, as if it had been fetched
/// (no server stands behind the seed account), so the device check can open and share it. Written
/// beside the final name and renamed into place. A file already there is left alone.
#[cfg(feature = "perf-gate")]
pub(crate) fn seed_file(engine: &Engine, account_id: &str, folder: &str, uid: u32, section: &str, bytes: &[u8]) -> Result<(), String> {
    let key = PartKey { account_id: account_id.into(), folder: folder.into(), uid, section: section.into() };
    let Some((name, _)) = name_of(engine.shared(), &key).map_err(|e| e.to_string())? else {
        return Err("the folder has no UIDVALIDITY".into());
    };
    let state = &engine.attachments().state;
    let path = state.path(&name);
    if path.is_file() {
        return Ok(());
    }
    let tmp = state.with_suffix(&name, TMP);
    fs::write(&tmp, bytes).and_then(|()| fs::rename(&tmp, &path)).map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LeaseParams {
    path: String,
}

/// `mobile.attachment.lease {path}` -> `{leaseId, ttlMs}`: eviction skips the file until
/// `mobile.attachment.release {leaseId}` or until the lease lapses. Leasing a file that already
/// has a live lease renews it and answers the same `leaseId`. `path` must be a finished
/// file this engine handed out: a cache file, or an offline one
/// (`<data>/offline/att/<account hash>/<name>`, which no LRU evicts: its lease is not recorded,
/// and its release answers false).
pub(crate) fn lease(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: LeaseParams = parse(params)?;
    let state = &engine.attachments().state;
    let path = Path::new(&p.path);
    if crate::offline::is_offline_attachment(engine.shared(), path) {
        if !path.is_file() {
            return Err(RpcError::Invalid("the file is gone".into()));
        }
        let ttl = state.lease_ttl();
        let mut t = lock(&state.table);
        t.next_lease += 1;
        return Ok(json!({ "leaseId": t.next_lease, "ttlMs": ttl.as_millis() as u64 }));
    }
    let name = match (path.parent(), path.file_name().and_then(|n| n.to_str())) {
        (Some(dir), Some(n)) if dir == state.dir && is_final_name(n) => n.to_string(),
        _ => return Err(RpcError::Invalid("not an attachment file".into())),
    };
    let ttl = state.lease_ttl();
    // Under the table lock, which eviction holds across its deletes: the file is either still
    // there (and now leased) or already gone.
    let mut t = lock(&state.table);
    if touch(path).is_err() {
        return Err(RpcError::Invalid("the file is gone".into()));
    }
    let until = Instant::now() + ttl;
    t.leased();
    // A live lease on the same file is renewed (a resumed share sheet leases again), not doubled.
    if let Some((id, l)) = t.leases.iter_mut().find(|(_, l)| l.name == name) {
        l.until = until;
        return Ok(json!({ "leaseId": *id, "ttlMs": ttl.as_millis() as u64 }));
    }
    t.next_lease += 1;
    let id = t.next_lease;
    t.leases.insert(id, Lease { name, until });
    Ok(json!({ "leaseId": id, "ttlMs": ttl.as_millis() as u64 }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReleaseParams {
    lease_id: u64,
}

/// `mobile.attachment.release {leaseId}` -> `{released}`: false when the lease had lapsed or was
/// released already.
pub(crate) fn release(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ReleaseParams = parse(params)?;
    let mut t = lock(&engine.attachments().state.table);
    let now = Instant::now();
    let released = t.leases.remove(&p.lease_id).is_some_and(|l| l.until > now);
    Ok(json!({ "released": released }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_are_stable_and_distinct() {
        let k = |a: &str, f: &str, uid: u32, s: &str| PartKey { account_id: a.into(), folder: f.into(), uid, section: s.into() };
        let n = file_name(&k("acct", "INBOX", 7, "2"), 42);
        assert!(is_final_name(&n), "{n}");
        // Fixed: a name a build wrote must still be found after an update.
        assert_eq!(n, file_name(&k("acct", "INBOX", 7, "2"), 42));
        assert_ne!(n, file_name(&k("acct", "INBOX", 7, "2"), 43), "UIDVALIDITY is part of the name");
        assert_ne!(file_name(&k("ab", "c", 1, "1"), 1), file_name(&k("a", "bc", 1, "1"), 1));
        assert!(valid_section("1.2", false) && !valid_section("", false) && !valid_section("0", false) && !valid_section("2 BODY[]", false));
        assert!(!valid_section("AAMkAD=", false), "an IMAP account takes part numbers only");
        assert!(valid_section("AAMkADk0-_+/x=", true) && valid_section("a.b", true));
        for bad in ["", "a b", "a]", ".", "..", "..."] {
            assert!(!valid_section(bad, true), "{bad:?}");
        }
    }

    fn engine() -> (tempfile::TempDir, Engine) {
        let tmp = tempfile::tempdir().unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        (tmp, e)
    }

    /// A finished file of `len` bytes, last opened `age` ago.
    fn finished(state: &State, seed: u8, len: usize, age: Duration) -> (String, PathBuf) {
        let name = format!("{:064x}", seed);
        let path = state.path(&name);
        fs::write(&path, vec![seed; len]).unwrap();
        OpenOptions::new().write(true).open(&path).unwrap().set_modified(SystemTime::now() - age).unwrap();
        (name, path)
    }

    fn set_age(path: &Path, age: Duration) {
        OpenOptions::new().write(true).open(path).unwrap().set_modified(SystemTime::now() - age).unwrap();
    }

    /// Past the cap the least recently opened files go first; a leased file is skipped until its
    /// lease is released or lapses, and the file just finished always stays.
    #[test]
    fn evicts_lru_past_cap_except_leased() {
        let (_tmp, e) = engine();
        let state = &e.attachments().state;
        state.cap.store(3_000, Ordering::SeqCst);
        let (_n1, p1) = finished(state, 1, 1_000, Duration::from_secs(50));
        let (_n2, p2) = finished(state, 2, 1_000, Duration::from_secs(40));
        let (_n3, p3) = finished(state, 3, 1_000, Duration::from_secs(30));
        let (n4, p4) = finished(state, 4, 1_000, Duration::from_secs(1));
        let lease = |p: &Path| e.rpc("mobile.attachment.lease", json!({ "path": p.to_string_lossy() })).unwrap()["leaseId"].as_u64().unwrap();

        // 1 is the oldest (leased long ago, as a share sheet left open would be) but leased: 2 goes.
        let l1 = lease(&p1);
        set_age(&p1, Duration::from_secs(60));
        assert_eq!(evict(state, &n4), 1);
        assert!(p1.is_file() && !p2.exists() && p3.is_file() && p4.is_file());

        // Released, it is the first to go.
        assert_eq!(e.rpc("mobile.attachment.release", json!({ "leaseId": l1 })).unwrap()["released"], true);
        let (n5, p5) = finished(state, 5, 1_000, Duration::ZERO);
        assert_eq!(evict(state, &n5), 1);
        assert!(!p1.exists() && p3.is_file() && p4.is_file() && p5.is_file());

        // A lapsed lease protects nothing; the file just finished survives even a cap of zero.
        state.lease_ttl_ms.store(1, Ordering::SeqCst);
        let l3 = lease(&p3);
        set_age(&p3, Duration::from_secs(30));
        std::thread::sleep(Duration::from_millis(20));
        state.cap.store(0, Ordering::SeqCst);
        assert_eq!(evict(state, &n5), 2);
        assert!(!p3.exists() && !p4.exists() && p5.is_file());
        assert_eq!(e.rpc("mobile.attachment.release", json!({ "leaseId": l3 })).unwrap()["released"], false);

        // `local` hands out paths; only a finished file in the cache dir can be leased.
        assert!(e.rpc("mobile.attachment.lease", json!({ "path": "/etc/hosts" })).is_err());
        let part = state.with_suffix(&n5, PART);
        fs::write(&part, b"x").unwrap();
        assert!(e.rpc("mobile.attachment.lease", json!({ "path": part.to_string_lossy() })).is_err());
        assert!(e.rpc("mobile.attachment.lease", json!({ "path": p4.to_string_lossy() })).is_err(), "an evicted file was leased");
    }

    /// A live lease on the same file is renewed, not doubled: the renewal keeps it protected
    /// past the first lease's expiry.
    #[test]
    fn leasing_again_renews_the_lease() {
        let (_tmp, e) = engine();
        let state = &e.attachments().state;
        state.lease_ttl_ms.store(1_000, Ordering::SeqCst);
        let (_, p1) = finished(state, 1, 1_000, Duration::from_secs(60));
        let (n2, _p2) = finished(state, 2, 1_000, Duration::ZERO);
        let lease = |p: &Path| e.rpc("mobile.attachment.lease", json!({ "path": p.to_string_lossy() })).unwrap()["leaseId"].as_u64().unwrap();
        let l = lease(&p1);
        std::thread::sleep(Duration::from_millis(600));
        assert_eq!(lease(&p1), l, "a second lease of a leased file is the same lease");
        std::thread::sleep(Duration::from_millis(600));
        // 1.2 s after the first lease (past its 1 s), 0.6 s after the renewal: still protected.
        set_age(&p1, Duration::from_secs(60));
        state.cap.store(0, Ordering::SeqCst);
        assert_eq!(evict(state, &n2), 0);
        assert!(p1.is_file());
        assert_eq!(e.rpc("mobile.attachment.release", json!({ "leaseId": l })).unwrap()["released"], true);
        assert_eq!(evict(state, &n2), 1);
        assert!(!p1.exists());
    }

    /// A lease that lands after an eviction pass scanned the directory but before it deletes is
    /// still respected: the lease is re-checked per file under the lock.
    #[test]
    fn a_lease_between_scan_and_delete_is_respected() {
        let (_tmp, e) = engine();
        let state = &e.attachments().state;
        state.cap.store(1_000, Ordering::SeqCst);
        let (n1, p1) = finished(state, 1, 1_000, Duration::from_secs(60));
        let (_n2, p2) = finished(state, 2, 1_000, Duration::from_secs(30));
        let (n3, p3) = finished(state, 3, 1_000, Duration::ZERO);
        let weak = Arc::downgrade(&e.attachments().state);
        *lock(&state.after_scan) = Some(Box::new(move || {
            let st = weak.upgrade().unwrap();
            let mut t = lock(&st.table);
            t.next_lease += 1;
            let id = t.next_lease;
            t.leases.insert(id, Lease { name: n1.clone(), until: Instant::now() + Duration::from_secs(60) });
        }));
        assert_eq!(evict(state, &n3), 1);
        assert!(p1.is_file(), "the file leased mid-pass was deleted");
        assert!(!p2.exists() && p3.is_file());
    }

    /// Every download runs on its own: two that hang (their servers stop answering mid-fetch) never
    /// hold back a third. With a shared pool of two workers the third waited behind them for good.
    #[test]
    fn a_hung_download_never_holds_back_another() {
        use mock_imap::state::{Mailbox, Message};
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let raw = "From: a <a@example.com>\r\nSubject: s\r\nMessage-ID: <h@x>\r\nMIME-Version: 1.0\r\n\
             Content-Type: multipart/mixed; boundary=\"m\"\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\nhi\r\n\
             --m\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"x.bin\"\r\n\
             Content-Transfer-Encoding: base64\r\n\r\naGVsbG8gd29ybGQ=\r\n--m--\r\n";
        let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_millis() as i64;
        let server = || {
            let mut mb = Mailbox::new("INBOX");
            mb.add(Message::new(1, raw).with_internal_ms(now - 86_400_000));
            mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb))
        };
        let servers = [server(), server(), server()];
        let (_tmp, e) = engine();
        let events: Arc<(Mutex<Vec<(String, Value)>>, Condvar)> = Arc::default();
        let sink = Arc::clone(&events);
        e.set_event_sink(move |n, v| {
            sink.0.lock().unwrap().push((n.to_string(), v));
            sink.1.notify_all();
        });
        let accounts: Vec<String> = servers
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let added = e
                    .rpc(
                        "mobile.accounts.add",
                        json!({ "email": format!("u{i}@example.test"), "password": "pw", "imapHost": s.host(), "imapPort": s.port(), "security": "none", "smtpHost": s.host(), "smtpPort": s.smtp_port(), "smtpSecurity": "starttls" }),
                    )
                    .unwrap();
                let account = added["account"]["id"].as_str().unwrap().to_string();
                crate::sync::sync_now_for_test(e.shared(), &account, None);
                account
            })
            .collect();
        // The first two servers stop answering at the part's fetch.
        let stalls = [servers[0].pause_command("FETCH"), servers[1].pause_command("FETCH")];
        let fetch = |account: &str| {
            e.rpc("mobile.attachment.fetch", json!({ "accountId": account, "folder": "INBOX", "uid": 1, "section": "2" })).unwrap()["jobId"].as_u64().unwrap()
        };
        fetch(&accounts[0]);
        fetch(&accounts[1]);
        assert!(stalls[0].entered(Duration::from_secs(30)) && stalls[1].entered(Duration::from_secs(30)), "both downloads reached the server");
        let third = fetch(&accounts[2]);
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut list = events.0.lock().unwrap();
        loop {
            if let Some((n, v)) = list.iter().find(|(n, v)| n != "mobile.attachment.progress" && n.starts_with("mobile.attachment.") && v["jobId"] == third) {
                assert_eq!(n, ATTACHMENT_DONE, "{v}");
                break;
            }
            assert!(Instant::now() < deadline, "the third download waited behind the hung ones");
            list = events.1.wait_timeout(list, Duration::from_millis(200)).unwrap().0;
        }
        drop(list);
        drop(stalls);
    }

    /// Downloads of one account share its connections: six at once never sign in more than
    /// [`PER_ACCOUNT`] times together (a server refuses past 10-15), and all six finish.
    #[test]
    fn one_accounts_downloads_stay_within_its_connections() {
        use mock_imap::state::{Mailbox, Message};
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let mut raw = String::from("From: a <a@example.com>\r\nSubject: s\r\nMessage-ID: <six@x>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"m\"\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\nhi\r\n");
        for i in 0..6 {
            raw.push_str(&format!("--m\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"f{i}.bin\"\r\nContent-Transfer-Encoding: base64\r\n\r\naGVsbG8gd29ybGQ=\r\n"));
        }
        raw.push_str("--m--\r\n");
        let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_millis() as i64;
        let mut mb = Mailbox::new("INBOX");
        mb.add(Message::new(1, raw).with_internal_ms(now - 86_400_000));
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let (_tmp, e) = engine();
        let events: Arc<(Mutex<Vec<(String, Value)>>, Condvar)> = Arc::default();
        let sink = Arc::clone(&events);
        e.set_event_sink(move |n, v| {
            sink.0.lock().unwrap().push((n.to_string(), v));
            sink.1.notify_all();
        });
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let account = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &account, None);
        let before = server.peak_connections();
        let jobs: Vec<u64> = (2..=7)
            .map(|section| {
                e.rpc("mobile.attachment.fetch", json!({ "accountId": account, "folder": "INBOX", "uid": 1, "section": section.to_string() })).unwrap()["jobId"].as_u64().unwrap()
            })
            .collect();
        let deadline = Instant::now() + Duration::from_secs(60);
        let mut list = events.0.lock().unwrap();
        loop {
            let done = jobs.iter().filter(|j| list.iter().any(|(n, v)| n == ATTACHMENT_DONE && v["jobId"] == **j)).count();
            if done == jobs.len() {
                break;
            }
            assert!(Instant::now() < deadline, "{done} of {} finished: {list:?}", jobs.len());
            list = events.1.wait_timeout(list, Duration::from_millis(200)).unwrap().0;
        }
        drop(list);
        assert!(server.peak_connections() <= before.max(PER_ACCOUNT), "peak {} connections", server.peak_connections());
    }

    /// A cancel that lands after the last slice is written but before the rename wins: no
    /// finished file, no `done`, the job ends CANCELLED; a cancel after that answers false.
    #[test]
    fn a_cancel_just_before_the_rename_wins() {
        use mock_imap::state::{Mailbox, Message};
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
        let raw = "From: a <a@example.com>\r\nSubject: s\r\nMessage-ID: <c@x>\r\nMIME-Version: 1.0\r\n\
             Content-Type: multipart/mixed; boundary=\"m\"\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\nhi\r\n\
             --m\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"x.bin\"\r\n\
             Content-Transfer-Encoding: base64\r\n\r\naGVsbG8gd29ybGQ=\r\n--m--\r\n";
        let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_millis() as i64;
        let mut mb = Mailbox::new("INBOX");
        mb.add(Message::new(1, raw).with_internal_ms(now - 86_400_000));
        let server = mock_imap::MockImap::start(mock_imap::Scenario::new().mailbox(mb));
        let (_tmp, e) = engine();
        let events: Arc<(Mutex<Vec<(String, Value)>>, Condvar)> = Arc::default();
        let sink = Arc::clone(&events);
        e.set_event_sink(move |n, v| {
            sink.0.lock().unwrap().push((n.to_string(), v));
            sink.1.notify_all();
        });
        let added = e
            .rpc(
                "mobile.accounts.add",
                json!({ "email": "u@example.test", "password": "pw", "imapHost": server.host(), "imapPort": server.port(), "security": "none", "smtpHost": server.host(), "smtpPort": server.smtp_port(), "smtpSecurity": "starttls" }),
            )
            .unwrap();
        let account = added["account"]["id"].as_str().unwrap().to_string();
        crate::sync::sync_now_for_test(e.shared(), &account, None);

        let weak = Arc::downgrade(&e.attachments().state);
        *lock(&e.attachments().state.before_finish) = Some(Box::new(move |id| {
            let st = weak.upgrade().unwrap();
            let t = lock(&st.table);
            t.jobs[&id].cancel.store(true, Ordering::SeqCst);
        }));
        let part = json!({ "accountId": account, "folder": "INBOX", "uid": 1, "section": "2" });
        let job = e.rpc("mobile.attachment.fetch", part.clone()).unwrap()["jobId"].as_u64().unwrap();
        let deadline = Instant::now() + Duration::from_secs(60);
        let mut list = events.0.lock().unwrap();
        let end = loop {
            if let Some(hit) = list.iter().find(|(n, v)| n.starts_with("mobile.attachment.") && n != "mobile.attachment.progress" && v["jobId"] == job) {
                break hit.clone();
            }
            assert!(Instant::now() < deadline, "no end: {list:?}");
            list = events.1.wait_timeout(list, Duration::from_millis(200)).unwrap().0;
        };
        drop(list);
        assert_eq!(end.0, ATTACHMENT_FAILED, "{end:?}");
        assert_eq!(end.1["code"], "CANCELLED");
        assert_eq!(e.rpc("mobile.attachment.local", part).unwrap()["path"], Value::Null);
        assert_eq!(fs::read_dir(&e.attachments().state.dir).unwrap().count(), 0, "files left behind");
        assert_eq!(e.rpc("mobile.attachment.cancel", json!({ "jobId": job })).unwrap()["cancelled"], false);
    }

    /// Open deletes partial files that cannot resume and keeps the ones that can.
    #[test]
    fn open_removes_partials_that_cannot_resume() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("cache").join(DIR);
        fs::create_dir_all(&dir).unwrap();
        let meta = |name: &str, age: Duration| {
            let p = dir.join(format!("{name}{META}"));
            fs::write(&p, b"{}").unwrap();
            OpenOptions::new().write(true).open(&p).unwrap().set_modified(SystemTime::now() - age).unwrap();
        };
        let (fresh, stale, orphan, lone_meta, done) = ("a".repeat(64), "b".repeat(64), "c".repeat(64), "d".repeat(64), "e".repeat(64));
        for n in [&fresh, &stale, &orphan] {
            fs::write(dir.join(format!("{n}{PART}")), b"x").unwrap();
        }
        meta(&fresh, Duration::from_secs(60));
        meta(&stale, STALE_PART + Duration::from_secs(60));
        meta(&lone_meta, Duration::ZERO);
        fs::write(dir.join(&done), b"done").unwrap();
        fs::write(dir.join(format!("{fresh}{META}{TMP}")), b"half").unwrap();
        let e = Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap();
        let mut left: Vec<String> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, [format!("{fresh}{PART}"), format!("{fresh}{META}"), done.clone()]);
        drop(e);
    }
}
