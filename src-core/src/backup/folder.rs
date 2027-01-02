//! One IMAP folder of a backup run: what it lacks, and the download of it.
//!
//! What keeps a mailbox of hundreds of thousands of messages moving:
//!
//! - **Several messages per request.** A lane is one connection; it takes up
//!   to `BATCH` messages in one FETCH. Premium runs three lanes, fifteen
//!   messages at once. One connection per message would need fifteen, which is
//!   all Gmail allows an account over every app and phone it has
//!   (`pool::MAX_CONNECTIONS_PER_ACCOUNT`). A provider that says "slow down"
//!   takes lanes away for the rest of the run (`Lanes::narrow`).
//! - **Each Gmail message once.** A message shows up in every label's folder
//!   and in All Mail under one X-GM-MSGID. It is downloaded for the first
//!   folder and copied from the vault for the others (`Gmail`). What the
//!   vault holds is known before the first folder starts (`know_gmail`).
//! - **The folder's list is kept** (`FolderList`). A run cut short goes on
//!   downloading from it at once, while the server is asked what changed since
//!   (`list_backup_changes`). A whole listing comes once a week.
//! - **Newest first, big messages last** (`in_order`): what a run cut short
//!   has saved is the most messages it could, and the recent ones.
//! - **Sizes are compared.** A copy whose size is not the server's is
//!   downloaded again, a damaged backup copy is written again from the vault.
//!   The list remembers what was compared, so a run looks at new copies only.

use super::*;
use crate::archive::{store_fetched, ArchiveProgress, DrivePace, StoreTo, SLOW_DRIVE_PAUSE_SECS};
use crate::clock::{now_ms, DAY_MS};
use crate::imap::abd_cmds::{self, BackupListing, BackupRow, Body, VALIDITY_CHANGED};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::AtomicUsize;
use std::sync::Mutex;
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};

/// Most messages of one run in flight, over all its lanes.
const AT_ONCE: usize = 15;
/// Where the run goes when the provider asks it to slow down.
const NARROWER: [usize; 2] = [10, 5];
/// The wait before it asks again.
const SLOW_DOWN_PAUSE: Duration = Duration::from_secs(2);
/// A request stops growing here: three lanes hold their messages in memory.
const BATCH_BYTES: u64 = 16 * 1024 * 1024;
/// The slowest download that is still waited for, in bytes per second.
const SLOWEST: u64 = 50_000;
/// Messages whose size the server got wrong before its sizes are ignored.
const WRONG_SIZES: usize = 3;
/// Everything is compared again after this long: disks lose data in silence.
const COMPARE_AGAIN_MS: i64 = 30 * DAY_MS;
/// A whole listing after this long, whatever the changes said.
const LIST_AGAIN_MS: i64 = 7 * DAY_MS;
/// A message over this waits until the smaller ones are saved.
const BIG: u32 = 1024 * 1024;
/// Custody entries written in one go.
const ENTRIES: usize = 100;
/// How often a waiting folder looks for Stop, or for a message another folder
/// is downloading.
const TICK: Duration = Duration::from_millis(100);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

// ── What the folders of a run share ─────────────────────────────────────────

pub(super) struct Shared {
    lanes: Arc<Lanes>,
    batch: usize,
    gmail: Mutex<Gmail>,
    wrong_sizes: AtomicUsize,
    pace: DrivePace,
    started: AtomicUsize,
}

impl Shared {
    pub(super) fn new(ctx: &BackupRunContext) -> Self {
        let lanes = ctx.mailbox_concurrency.clamp(1, 5);
        let batch = ctx.message_concurrency.clamp(1, AT_ONCE / lanes);
        // The daily limit is looked at between requests.
        let batch = ctx.limit.as_ref().map_or(batch, |limit| batch.min(limit.check_every.max(1)));
        Self {
            lanes: Arc::new(Lanes::new(lanes, batch)),
            batch,
            gmail: Default::default(),
            wrong_sizes: Default::default(),
            pace: Default::default(),
            started: Default::default(),
        }
    }

    fn sizes_count(&self) -> bool {
        self.wrong_sizes.load(Ordering::Relaxed) < WRONG_SIZES
    }
}

/// A saved copy.
#[derive(Clone)]
enum Copy {
    /// In the vault: its folder and uid, and whether this run wrote it.
    Vault(Arc<str>, u32, bool),
    /// In the archive, written by this run.
    Archive(PathBuf),
}

/// Gmail's message ids: where a copy of one is, and which are on their way.
#[derive(Default)]
struct Gmail {
    saved: HashMap<u64, Copy>,
    fetching: HashSet<u64>,
}

/// The run's connections. A semaphore, so folders take turns.
struct Lanes {
    slots: Arc<Semaphore>,
    batch: usize,
    width: Mutex<Width>,
}

struct Width {
    lanes: usize,
    /// Lanes taken away while they were in use.
    owed: usize,
}

struct Lane {
    permit: Option<OwnedSemaphorePermit>,
    of: Arc<Lanes>,
    /// How many lanes there were when this one was handed out.
    width: usize,
}

impl Lanes {
    fn new(lanes: usize, batch: usize) -> Self {
        Self { slots: Arc::new(Semaphore::new(lanes)), batch, width: Mutex::new(Width { lanes, owed: 0 }) }
    }

    async fn take(self: Arc<Self>) -> Lane {
        let permit = Arc::clone(&self.slots).acquire_owned().await.ok();
        let width = lock(&self.width).lanes;
        Lane { permit, of: self, width }
    }

    /// The provider refused a lane handed out at `seen` lanes. `false`: there
    /// is nothing left to take away. Lanes refused together count once.
    fn narrow(&self, seen: usize) -> bool {
        let mut width = lock(&self.width);
        if width.lanes < seen {
            return true;
        }
        let Some(lanes) = NARROWER.iter().map(|n| (n / self.batch).max(1)).find(|n| *n < width.lanes) else { return false };
        info!("backup: the provider asked to slow down: {} messages at once", lanes * self.batch);
        width.owed += width.lanes - lanes;
        width.lanes = lanes;
        true
    }
}

impl Drop for Lane {
    fn drop(&mut self) {
        let mut width = lock(&self.of.width);
        if width.owed > 0 {
            width.owed -= 1;
            if let Some(permit) = self.permit.take() {
                permit.forget();
            }
        }
    }
}

// ── The folder's list ───────────────────────────────────────────────────────

/// What the server listed last time, beside the mailbox's `cur/`: it moves,
/// renames and goes with the folder.
const LIST_FILE: &str = ".backup-list.json";

#[derive(Clone, serde::Serialize, serde::Deserialize, Default)]
struct FolderList {
    validity: Option<u32>,
    /// The backup location the comparisons were made against.
    mirror: Option<String>,
    /// When the comparisons began.
    since: i64,
    /// The server's change number the list goes with, and when the folder was
    /// last listed whole.
    modseq: Option<u64>,
    listed: i64,
    /// When the server last said what the folder has, whole or as changes.
    #[serde(default)]
    asked: i64,
    /// `(uid, size, X-GM-MSGID or 0, marks)`, ascending by uid.
    rows: Vec<(u32, u32, u64, u8)>,
}

/// A row's marks: compared, then one bit per flag the vault keeps.
const COMPARED: u8 = 1;
const FLAGS: [(u8, &str); 4] = [(2, "\\Seen"), (4, "\\Answered"), (8, "\\Flagged"), (16, "\\Draft")];

fn marks_of(flags: &[String], compared: bool) -> u8 {
    let bits = FLAGS.iter().filter(|(_, name)| flags.iter().any(|f| f.eq_ignore_ascii_case(name)));
    bits.fold(u8::from(compared) * COMPARED, |marks, (bit, _)| marks | bit)
}

impl FolderList {
    fn backup_rows(&self) -> Vec<BackupRow> {
        let flags = |marks: u8| FLAGS.iter().filter(|(bit, _)| marks & bit != 0).map(|(_, name)| name.to_string()).collect();
        self.rows
            .iter()
            .map(|&(uid, size, gm, marks)| BackupRow { uid, size, gm_msgid: Some(gm).filter(|gm| *gm != 0), flags: flags(marks) })
            .collect()
    }

    fn load(dir: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(dir.join(LIST_FILE)).ok()?).ok()
    }

    /// The uids whose copies were compared, with the size they had. Empty for
    /// another backup location, or after `COMPARE_AGAIN_MS`.
    fn compared(&self, mirror: Option<&str>, now: i64) -> HashMap<u32, u32> {
        let other = mirror.is_some() && mirror != self.mirror.as_deref();
        if other || now.saturating_sub(self.since) > COMPARE_AGAIN_MS {
            return HashMap::new();
        }
        self.rows.iter().filter(|r| r.3 & COMPARED != 0).map(|r| (r.0, r.1)).collect()
    }
}

/// The folder's emails as a run last listed them, and when. `None`: no run did.
pub(super) fn listed(dir: &Path) -> Option<(i64, Vec<Entry>)> {
    let kept = FolderList::load(dir).filter(|kept| kept.asked > 0)?;
    Some((kept.asked, kept.rows.iter().map(|&(uid, _, gm, marks)| (uid, Some(gm).filter(|gm| *gm != 0), marks & COMPARED != 0)).collect()))
}

/// The folder's emails now, for a check: the list a run kept brought up to
/// date, whatever its length, else a listing of `count` messages. `None`: it
/// can only be counted.
pub(super) async fn listed_now(pool: &ImapPool, account: &ImapConfig, dir: &Path, mailbox: &str, count: usize) -> Option<Vec<Entry>> {
    let from = dir.to_path_buf();
    let kept = tokio::task::spawn_blocking(move || FolderList::load(&from)).await.ok()?;
    let rows = match &kept {
        Some(kept) => changes_since(pool, account, mailbox, kept, CHECK_WAIT).await.ok().flatten().map(|(listing, _)| listing),
        None => None,
    };
    let rows = match rows {
        Some(listing) => listing,
        // shortcut: a list this long outlasts the check's time limit, so the
        // folder is only counted until a run has listed it.
        None if count > LIST_MAX => return None,
        None => listing(pool, account, mailbox, CHECK_WAIT).await.inspect_err(|e| warn!("backup status: {} is only counted: {}", mailbox, e)).ok()?,
    };
    let compared: HashMap<u32, u32> = kept
        .filter(|kept| kept.validity == rows.validity)
        .map(|kept| kept.rows.iter().filter(|r| r.3 & COMPARED != 0).map(|r| (r.0, r.1)).collect())
        .unwrap_or_default();
    Some(rows.rows.iter().map(|r| (r.uid, r.gm_msgid, compared.get(&r.uid) == Some(&r.size))).collect())
}

/// Seconds a check waits for one folder, and the longest list it asks for.
const CHECK_WAIT: u64 = 120;
const LIST_MAX: usize = 100_000;

/// A message to download, or to copy from another label's folder.
#[derive(Clone, Debug)]
struct Want {
    uid: u32,
    size: u32,
    gm: u64,
    flags: Vec<String>,
    /// The vault holds a copy of another size.
    damaged: bool,
}

impl Want {
    fn from_row(row: &BackupRow, damaged: bool) -> Self {
        Want { uid: row.uid, size: row.size, gm: row.gm_msgid.unwrap_or(0), flags: row.flags.clone(), damaged }
    }
}

/// Newest first, the big ones after the rest. `rows` ascend by uid, and the
/// server hands uids out in arrival order.
fn in_order<'a>(rows: impl DoubleEndedIterator<Item = &'a BackupRow>) -> VecDeque<Want> {
    let (mut wants, big): (Vec<_>, Vec<_>) = rows.rev().map(|r| Want::from_row(r, false)).partition(|w| w.size <= BIG);
    wants.extend(big);
    wants.into()
}

enum News {
    /// The folder now, and the uids whose flags may differ from the last list
    /// (`None`: any).
    Listed(BackupListing, Option<HashSet<u32>>),
    /// The server would not list the folder, and why.
    NotListed(String),
    Limited,
    /// Vault copies that match the server's size, and those that do not.
    Compared { good: Vec<u32>, damaged: Vec<u32> },
}

/// What one request came to.
#[derive(Default)]
struct Done {
    /// Saved, with the custody entry and whether the size is settled.
    saved: Vec<(u32, serde_json::Value, bool)>,
    /// Looked at and left as they are.
    left: Vec<u32>,
    gone: Vec<u32>,
    failed: Vec<(u32, String)>,
    /// To be asked for again.
    again: Vec<Want>,
    limited: bool,
    /// The folder is another one than the list these came from.
    recreated: Vec<Want>,
    validity: Option<u32>,
    /// The archive cannot be written: the run ends.
    broken: Option<String>,
}

/// The provider wants fewer requests, not no more today.
fn asks_to_slow_down(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("throttled") || error.contains("too many")
}

/// Notes which Gmail messages the vault holds, in every folder, before the
/// first one starts. All Mail comes last, so an account that has it but lacks
/// a label used to download the label's messages again. An All Mail kept
/// before there were lists is listed here.
pub(super) async fn know_gmail(ctx: &BackupRunContext, shared: &Shared, folders: &[&imap::MailboxInfo]) {
    for folder in folders {
        if ctx.cancel.load(Ordering::Relaxed) {
            return;
        }
        let mailbox = folder.path.as_str();
        let dir = crate::message_store::mailbox_dir(&ctx.archive_ctx.root, &ctx.account_id, mailbox);
        let at = dir.clone();
        let read = tokio::task::spawn_blocking(move || {
            let held = scan_cur_uids(&crate::message_store::maildir_messages_dir(&at)).unwrap_or_default();
            (FolderList::load(&at), held)
        });
        let Ok((kept, held)) = read.await else { continue };
        if held.is_empty() {
            continue;
        }
        (ctx.pulse)();
        let kept = match kept {
            None if abd_cmds::has_attr(&folder.flags, "All") => match list(ctx, mailbox, None).await {
                Ok((listing, _)) => {
                    let now = now_ms();
                    let list = kept_list(ctx, listing.validity, listing.modseq, now, now, now, &listing.rows, &HashMap::new());
                    save_list(ctx, &dir, list.clone()).await;
                    list
                }
                // Its own turn lists it again, and says why it cannot.
                Err(e) => {
                    warn!("backup: {}: not listed ahead: {}", mailbox, e);
                    continue;
                }
            },
            kept => kept.unwrap_or_default(),
        };
        let here: Arc<str> = mailbox.into();
        let mut gmail = lock(&shared.gmail);
        for &(uid, _, gm, _) in kept.rows.iter().filter(|r| r.2 != 0 && held.contains(&r.0)) {
            gmail.saved.entry(gm).or_insert_with(|| Copy::Vault(Arc::clone(&here), uid, false));
        }
    }
}

/// Frees this computer of what the archive holds (`plan::free`), folder by
/// folder. `covered`: the folders this run backed up, whose lists are fresh.
pub(super) async fn free_up(ctx: &BackupRunContext, folders: &[&imap::MailboxInfo], covered: impl Fn(&imap::MailboxInfo) -> bool) -> Result<(), String> {
    let everything = folders.iter().find(|f| abd_cmds::has_attr(&f.flags, "All"));
    let elsewhere: plan::ByGmailId = match everything {
        Some(all) => {
            let dir = crate::message_store::mailbox_dir(&ctx.archive_ctx.root, &ctx.account_id, &all.path);
            let cur = ctx.mirror_root.as_deref().map(|root| crate::maildir::mirror_cur(Path::new(root), &ctx.account.email, &all.path)).transpose()?;
            ctx.on_drive("freeing space", move |_| {
                let files = cur.map(|cur| crate::maildir::mirror_file_map(&cur)).unwrap_or_default();
                let rows = FolderList::load(&dir).unwrap_or_default().rows;
                rows.iter().filter(|r| r.2 != 0).filter_map(|r| Some((r.2, files.get(&r.0)?.clone()))).collect()
            })
            .await?
            .unwrap_or_default()
        }
        None => HashMap::new(),
    };
    for folder in folders {
        if ctx.cancel.load(Ordering::Relaxed) || ctx.drive_stuck() {
            break;
        }
        let mailbox = folder.path.as_str();
        let (root, account, name) = (ctx.archive_ctx.root.clone(), ctx.account_id.clone(), mailbox.to_string());
        let (kept, any) = tokio::task::spawn_blocking(move || {
            let any = !crate::message_store::archived_paths(&root, &account, &name).is_empty();
            (FolderList::load(&crate::message_store::mailbox_dir(&root, &account, &name)), any)
        })
        .await
        .map_err(|e| format!("folder listing panicked: {e}"))?;
        if !any {
            continue;
        }
        let rows = match kept {
            Some(kept) if covered(folder) => kept.backup_rows(),
            kept => match list(ctx, mailbox, kept.as_ref()).await {
                Ok((listing, _)) => listing.rows,
                Err(e) => {
                    warn!("backup: {}: not listed, nothing freed: {}", mailbox, e);
                    continue;
                }
            },
        };
        let on_server = rows.into_iter().map(|r| (r.uid, r.gm_msgid.and_then(|gm| elsewhere.get(&gm).cloned()))).collect();
        let freed = plan::free(ctx, mailbox, on_server).await?;
        info!("backup: {}: {} copies freed on this computer", mailbox, freed);
    }
    Ok(())
}

pub(super) async fn run(ctx: &BackupRunContext, shared: &Arc<Shared>, mailbox: &str, out: &mut ImapFolderOutcome) -> Result<(), String> {
    let archive = &ctx.archive_ctx;
    let dir = crate::message_store::mailbox_dir(&archive.root, &ctx.account_id, mailbox);
    let mut held = uids_after_presync(ctx, mailbox).await?;
    if ctx.cancel.load(Ordering::Relaxed) {
        return Ok(());
    }
    let list_dir = dir.clone();
    let mut kept = tokio::task::spawn_blocking(move || FolderList::load(&list_dir)).await.map_err(|e| format!("folder list panicked: {e}"))?;
    if ctx.plan.archive {
        let noted = plan::archive_numbering(ctx, mailbox).await?;
        kept = kept.filter(|k| noted.is_none() || k.validity == noted);
    }
    let known = kept.as_ref().and_then(|k| k.validity);
    let now = now_ms();
    let mut compared = kept.as_ref().map(|k| k.compared(ctx.mirror_root.as_deref(), now)).unwrap_or_default();
    let since = kept.as_ref().filter(|_| !compared.is_empty()).map_or(now, |k| k.since);
    let mut validity = kept.as_ref().and_then(|k| k.validity);

    // The list the last run had, before the server's new one is in.
    let mut queue: VecDeque<Want> = VecDeque::new();
    let mut modseq = kept.as_ref().and_then(|k| k.modseq);
    let mut listed_at = kept.as_ref().map_or(now, |k| k.listed);
    if let Some(kept) = kept.as_ref().filter(|k| k.validity.is_some()) {
        queue = in_order(kept.backup_rows().iter().filter(|r| !held.contains(&r.uid)));
    }
    if !queue.is_empty() {
        info!("backup: {}: going on with {} messages of the last list", mailbox, queue.len());
        ctx.to_download(mailbox, queue.len());
    }

    let (tell, mut news) = mpsc::unbounded_channel();
    let mut look = tokio::spawn(net_activity::with_purpose("backup", look(ctx.clone(), Arc::clone(shared), mailbox.to_string(), kept, now, tell.clone())));
    // Kept for the comparison, which follows the listing.
    let mut tell = Some(tell);
    let mut looking = true;
    let mut listed: Option<Vec<BackupRow>> = None;
    // Never asked for again in this run: here already, saved, failed or gone.
    let mut settled: HashSet<u32> = HashSet::new();
    let mut in_flight: HashMap<u32, Want> = HashMap::new();
    let mut entries: Vec<serde_json::Value> = Vec::new();
    let mut requests: tokio::task::JoinSet<Done> = tokio::task::JoinSet::new();
    let mut lane = Box::pin(Arc::clone(&shared.lanes).take());
    let mut broken: Option<String> = None;

    loop {
        if queue.is_empty() {
            // Out of the line: a turn nobody takes is a lane nobody uses.
            lane = Box::pin(Arc::clone(&shared.lanes).take());
        }
        if ctx.cancel.load(Ordering::Relaxed) || (!looking && queue.is_empty() && requests.is_empty()) {
            break;
        }
        tokio::select! {
            biased;
            said = news.recv(), if looking => match said {
                None => looking = false,
                Some(News::Limited) => {
                    out.bandwidth_limited = true;
                    ctx.cancel.store(true, Ordering::Relaxed);
                }
                Some(News::NotListed(error)) => {
                    tell = None;
                    out.unlisted = Some(format!("{mailbox} was not backed up: {error}"));
                }
                Some(News::Listed(BackupListing { validity: valid, modseq: number, rows }, changed)) => {
                    if validity != valid {
                        compared.clear();
                    }
                    validity = valid;
                    if ctx.plan.archive {
                        match plan::archive_numbered(ctx, mailbox, known, valid).await {
                            Ok(false) => {}
                            Ok(true) => {
                                held.clear();
                                settled.clear();
                            }
                            Err(e) => {
                                broken = Some(e);
                                break;
                            }
                        }
                    }
                    if !ctx.plan.archive && rows.is_empty() && keep_numbering(&dir, known, valid) {
                        // Said once: the list saved below carries the new numbering.
                        if known != valid && !held.is_empty() {
                            out.unlisted = Some(format!("{mailbox} is empty on the mail server, which numbered it anew. Your saved emails stay in your vault"));
                        }
                    } else if !ctx.plan.archive {
                        match follow_numbering(ctx, mailbox, &dir, known, valid, &rows).await {
                            Ok(false) => {}
                            Ok(true) => {
                                settled.clear();
                                match uids_after_presync(ctx, mailbox).await {
                                    Ok(uids) => held = uids,
                                    Err(e) => {
                                        broken = Some(e);
                                        break;
                                    }
                                }
                            }
                            // By uid alone, other messages would pass for these.
                            Err(e) => {
                                warn!("backup: {}: numbered anew, not followed: {}", mailbox, e);
                                out.unlisted = Some(format!("{mailbox} was not backed up: the mail server numbered its emails anew and your saved copies could not be matched to them ({e})"));
                                tell = None;
                                queue.clear();
                                continue;
                            }
                        }
                    }
                    queue = in_order(
                        rows.iter().filter(|r| !held.contains(&r.uid) && !settled.contains(&r.uid) && !in_flight.contains_key(&r.uid)),
                    );
                    info!("backup: {}: server={} local={} missing={}", mailbox, rows.len(), held.len(), queue.len());
                    ctx.to_download(mailbox, out.backed_up + queue.len() + in_flight.len());
                    compared.retain(|uid, size| rows.binary_search_by_key(uid, |r| r.uid).is_ok_and(|at| rows[at].size == *size));
                    // Before the download, not after it: by then the flags
                    // listed above are hours old on a huge folder, and a
                    // stopped run never got that far.
                    let flags: Vec<_> = rows
                        .iter()
                        .filter(|r| changed.as_ref().is_none_or(|changed| changed.contains(&r.uid)))
                        .map(|r| (r.uid, r.flags.clone()))
                        .collect();
                    let to_compare = held_rows(shared, ctx.plan.archive, mailbox, &rows, &held, &compared);
                    // An archive keeps a message as it came.
                    if !ctx.plan.archive {
                        let here: HashSet<u32> = held.union(&settled).copied().collect();
                        if let Err(e) = catch_up_flags(ctx, mailbox, catch_up_changes(&flags, &here)).await {
                            broken = Some(e);
                            break;
                        }
                    }
                    if changed.is_none() {
                        listed_at = now;
                    }
                    // Flags not caught up with are listed as changed again.
                    if !ctx.cancel.load(Ordering::Relaxed) && !ctx.drive_stuck() {
                        modseq = number;
                    }
                    save_list(ctx, &dir, kept_list(ctx, validity, modseq, since, listed_at, now, &rows, &compared)).await;
                    listed = Some(rows);
                    // After the flags, which rename the files it looks at.
                    if let Some(tell) = tell.take().filter(|_| !to_compare.is_empty()) {
                        look = tokio::spawn(compare(ctx.clone(), mailbox.to_string(), to_compare, tell));
                    }
                }
                Some(News::Compared { good, damaged }) => {
                    compared.extend(good.iter().filter_map(|uid| row_of(&listed, *uid)).map(|r| (r.uid, r.size)));
                    if !damaged.is_empty() {
                        warn!("backup: {}: {} copies differ in size from the server's, downloading them again", mailbox, damaged.len());
                    }
                    queue.extend(damaged.iter().rev().filter_map(|uid| row_of(&listed, *uid)).map(|r| Want::from_row(r, true)));
                }
            },
            Some(done) = requests.join_next(), if !requests.is_empty() => {
                let done = match done {
                    Ok(done) => done,
                    Err(e) => {
                        broken = Some(format!("backup request panicked: {e}"));
                        break;
                    }
                };
                if done.broken.is_some() {
                    broken = done.broken;
                    count_saved(ctx, mailbox, done.saved, &mut in_flight, &mut compared, &mut entries, out);
                    break;
                }
                settled.extend(done.saved.iter().map(|s| s.0));
                count_saved(ctx, mailbox, done.saved, &mut in_flight, &mut compared, &mut entries, out);
                for uid in done.left {
                    if let Some(want) = in_flight.remove(&uid) {
                        compared.insert(uid, want.size);
                    }
                    settled.insert(uid);
                }
                for uid in done.gone {
                    in_flight.remove(&uid);
                    settled.insert(uid);
                }
                for (uid, error) in done.failed {
                    warn!("backup: {}: UID {} failed: {}", mailbox, uid, error);
                    in_flight.remove(&uid);
                    settled.insert(uid);
                    out.errors += 1;
                    out.last_error = Some(error);
                }
                for want in done.again {
                    in_flight.remove(&want.uid);
                    queue.push_front(want);
                }
                if done.limited {
                    out.bandwidth_limited = true;
                    ctx.cancel.store(true, Ordering::Relaxed);
                }
                if !done.recreated.is_empty() {
                    if listed.is_some() && done.validity == validity {
                        // Deleted and made again while it was read: the next
                        // run lists it afresh.
                        out.unlisted = Some(format!("{mailbox} was not backed up: the folder changed on the server"));
                        queue.clear();
                        continue;
                    }
                    if listed.is_none() {
                        queue.clear();
                    }
                    for old in done.recreated {
                        in_flight.remove(&old.uid);
                        queue.extend(row_of(&listed, old.uid).map(|r| Want::from_row(r, false)));
                    }
                }
                if entries.len() >= ENTRIES {
                    append_entries(ctx, mailbox, &mut entries).await;
                }
                emit_count(ctx, mailbox, out, queue.len() + in_flight.len(), None);
            },
            got = &mut lane, if !queue.is_empty() => {
                lane = Box::pin(Arc::clone(&shared.lanes).take());
                let (fetch, copy) = next_request(shared, &mut queue);
                let count = fetch.len() + copy.len();
                if count == 0 {
                    // All of it is being downloaded for another folder.
                    drop(got);
                    if !queue.is_empty() {
                        tokio::time::sleep(TICK).await;
                    }
                    continue;
                }
                if day_is_spent(ctx, shared, fetch.len()).await {
                    release(shared, &fetch);
                    ctx.cancel.store(true, Ordering::Relaxed);
                    continue;
                }
                in_flight.extend(fetch.iter().chain(copy.iter().map(|c| &c.0)).map(|w| (w.uid, w.clone())));
                if let Some(ms) = shared.pace.slow() {
                    emit_count(ctx, mailbox, out, queue.len() + in_flight.len(), Some(ms));
                }
                requests.spawn(net_activity::with_purpose(
                    "backup",
                    request(ctx.clone(), Arc::clone(shared), mailbox.to_string(), validity, fetch, copy, got),
                ));
            },
            _ = tokio::time::sleep(TICK) => {}
        }
    }

    // What is on its way is waited for: a write is never left half counted.
    if broken.is_some() {
        ctx.cancel.store(true, Ordering::SeqCst);
    }
    look.abort();
    while let Some(done) = requests.join_next().await {
        let done = match done {
            Ok(done) => done,
            Err(e) => {
                broken.get_or_insert(format!("backup request panicked: {e}"));
                continue;
            }
        };
        out.bandwidth_limited |= done.limited;
        if let Some(why) = done.broken {
            broken.get_or_insert(why);
        }
        count_saved(ctx, mailbox, done.saved, &mut in_flight, &mut compared, &mut entries, out);
        for (_, error) in done.failed {
            out.errors += 1;
            out.last_error = Some(error);
        }
    }
    append_entries(ctx, mailbox, &mut entries).await;
    if let Some(rows) = &listed {
        save_list(ctx, &dir, kept_list(ctx, validity, modseq, since, listed_at, now, rows, &compared)).await;
    }
    if let Some(error) = broken {
        return Err(error);
    }
    out.completed = !ctx.cancel.load(Ordering::Relaxed) && out.unlisted.is_none();
    Ok(())
}

fn count_saved(
    ctx: &BackupRunContext,
    mailbox: &str,
    saved: Vec<(u32, serde_json::Value, bool)>,
    in_flight: &mut HashMap<u32, Want>,
    compared: &mut HashMap<u32, u32>,
    entries: &mut Vec<serde_json::Value>,
    out: &mut ImapFolderOutcome,
) {
    for (uid, entry, sized) in saved {
        if let Some(want) = in_flight.remove(&uid).filter(|_| sized) {
            compared.insert(uid, want.size);
        }
        out.backed_up += 1;
        out.external_failures += usize::from(entry["_external_copy_failed"] == true);
        entries.push(entry);
        ctx.saved(mailbox, |n| n + 1);
    }
}

fn row_of(rows: &Option<Vec<BackupRow>>, uid: u32) -> Option<&BackupRow> {
    let rows = rows.as_deref()?;
    rows.binary_search_by_key(&uid, |r| r.uid).ok().map(|at| &rows[at])
}

/// The next request off the queue: what to download, and what to copy from
/// the folder that has it. Skips what another folder is downloading.
fn next_request(shared: &Shared, queue: &mut VecDeque<Want>) -> (Vec<Want>, Vec<(Want, Copy)>) {
    let (mut fetch, mut copy, mut later) = (Vec::new(), Vec::new(), Vec::new());
    let mut bytes = 0u64;
    let mut gmail = lock(&shared.gmail);
    while fetch.len() + copy.len() < shared.batch {
        let Some(want) = queue.pop_front() else { break };
        if want.damaged && !shared.sizes_count() {
            continue;
        }
        if want.gm != 0 {
            if let Some(source) = gmail.saved.get(&want.gm).filter(|_| !want.damaged).cloned() {
                copy.push((want, source));
                continue;
            }
            if gmail.fetching.contains(&want.gm) {
                later.push(want);
                continue;
            }
        }
        if !fetch.is_empty() && bytes + u64::from(want.size) > BATCH_BYTES {
            later.push(want);
            break;
        }
        bytes += u64::from(want.size);
        if want.gm != 0 {
            gmail.fetching.insert(want.gm);
        }
        fetch.push(want);
    }
    // At the end: a queue of nothing else must not be searched every time.
    queue.extend(later);
    (fetch, copy)
}

fn release(shared: &Shared, wants: &[Want]) {
    let mut gmail = lock(&shared.gmail);
    for want in wants {
        gmail.fetching.remove(&want.gm);
    }
}

/// The user's daily limit, looked at once per `check_every` messages.
async fn day_is_spent(ctx: &BackupRunContext, shared: &Shared, messages: usize) -> bool {
    let Some(limit) = ctx.limit.clone() else { return false };
    let from = shared.started.fetch_add(messages, Ordering::Relaxed);
    if !(from..from + messages).any(|n| n % limit.check_every.max(1) == 0) {
        return false;
    }
    tokio::task::spawn_blocking(move || limit.check()).await.is_ok_and(|spent| spent.is_some())
}

/// Whether an empty folder is numbered otherwise than the vault's copies of it
/// (`listed`: as in `follow_numbering`). They wait as they are, noted as of
/// their own numbering, for a list they can be matched with.
fn keep_numbering(dir: &Path, listed: Option<u32>, now: Option<u32>) -> bool {
    let noted = crate::maildir::read_generation(dir);
    let (Some(was), Some(now)) = (noted.or(listed), now) else { return false };
    if was == now {
        return false;
    }
    if noted.is_none() {
        if let Err(e) = crate::maildir::write_generation(dir, was) {
            warn!("backup: {:?}: numbering not noted: {}", dir, e);
        }
    }
    true
}

/// The vault's copies follow a folder the server numbered anew, and so do the
/// backup folder's. `listed`: the numbering of the last run's list, for a
/// folder the app never opened. `true`: the uids here may be others now.
async fn follow_numbering(ctx: &BackupRunContext, mailbox: &str, dir: &Path, listed: Option<u32>, now: Option<u32>, rows: &[BackupRow]) -> Result<bool, String> {
    let (Some(was), Some(now)) = (crate::maildir::read_generation(dir).or(listed), now) else { return Ok(false) };
    if was == now {
        return Ok(false);
    }
    info!("backup: {}: numbered anew by the server ({} to {}), matching the copies", mailbox, was, now);
    let uids: Arc<Vec<u32>> = Arc::new(rows.iter().map(|r| r.uid).collect());
    let (validity, found) = ctx
        .archive_ctx
        .pool
        .run_read(&ctx.account, false, |mut session| {
            let (path, uids) = (mailbox.to_string(), Arc::clone(&uids));
            async move {
                let got = imap::bounded("Message-IDs", LIST_WAIT, abd_cmds::message_ids_in_generation(&mut session, &path, &uids)).await?;
                Ok((got, session, Some(path)))
            }
        })
        .await?;
    if validity != Some(now) {
        return Err(VALIDITY_CHANGED.to_string());
    }
    let ids = found.into_iter().filter_map(|(uid, id)| Some((id?, uid))).collect();
    let (follow, name) = (Arc::clone(&ctx.follow_numbering), mailbox.to_string());
    tokio::task::spawn_blocking(move || follow(&name, &Renumbered { was, now, ids })).await.map_err(|e| format!("numbering panicked: {e}"))??;
    if let Some(root) = ctx.live_mirror().map(PathBuf::from) {
        let cur = crate::maildir::mirror_cur(&root, &ctx.account.email, mailbox)?;
        ctx.on_drive("numbering", move |_| plan::settle_generation(&root, &cur, Some(was), now)).await?.transpose()?;
    }
    Ok(true)
}

// ── Listing and comparing, beside the download ──────────────────────────────

async fn look(ctx: BackupRunContext, shared: Arc<Shared>, mailbox: String, kept: Option<FolderList>, now: i64, tell: mpsc::UnboundedSender<News>) {
    let news = loop {
        let seen = lock(&shared.lanes.width).lanes;
        match list(&ctx, &mailbox, kept.as_ref().filter(|k| now.saturating_sub(k.listed) < LIST_AGAIN_MS)).await {
            Ok((listing, changed)) => break News::Listed(listing, changed),
            Err(e) if asks_to_slow_down(&e) && shared.lanes.narrow(seen) => tokio::time::sleep(SLOW_DOWN_PAUSE).await,
            // No folder will be listed until the limit is over.
            Err(e) if asks_to_slow_down(&e) || imap::is_bandwidth_limited(&e) => break News::Limited,
            // One folder the server will not give up must not cost the
            // folders listed after it.
            Err(e) => {
                warn!("backup: {}: not listed: {}", mailbox, e);
                break News::NotListed(e);
            }
        }
    };
    let _ = tell.send(news);
}

/// Notes which Gmail messages the vault holds in this folder, and returns the
/// copies whose size was not compared yet.
fn held_rows(shared: &Shared, archive: bool, mailbox: &str, rows: &[BackupRow], held: &HashSet<u32>, compared: &HashMap<u32, u32>) -> Vec<(u32, u32)> {
    let here: Arc<str> = mailbox.into();
    let mut gmail = lock(&shared.gmail);
    let mut to_compare = Vec::new();
    for row in rows.iter().filter(|r| held.contains(&r.uid)) {
        if let Some(gm) = row.gm_msgid.filter(|_| !archive) {
            gmail.saved.entry(gm).or_insert_with(|| Copy::Vault(Arc::clone(&here), row.uid, false));
        }
        if row.size > 0 && compared.get(&row.uid) != Some(&row.size) {
            to_compare.push((row.uid, row.size));
        }
    }
    to_compare
}

async fn compare(ctx: BackupRunContext, mailbox: String, rows: Vec<(u32, u32)>, tell: mpsc::UnboundedSender<News>) {
    match compare_sizes(&ctx, &mailbox, rows).await {
        Ok(Some((good, damaged))) => {
            let _ = tell.send(News::Compared { good, damaged });
        }
        Ok(None) => {}
        Err(e) => warn!("backup: {}: sizes not compared: {}", mailbox, e),
    }
    ctx.verifying(&mailbox, 0, 0);
}

/// The folder's messages: the kept list brought up to date with what changed
/// since, else a whole listing. The uids that changed come with the former.
async fn list(ctx: &BackupRunContext, mailbox: &str, kept: Option<&FolderList>) -> Result<(BackupListing, Option<HashSet<u32>>), String> {
    let pool = &ctx.archive_ctx.pool;
    if let Some(kept) = kept {
        match changes_since(pool, &ctx.account, mailbox, kept, LIST_WAIT).await {
            Ok(Some((listing, changed))) => return Ok((listing, Some(changed))),
            Ok(None) => {}
            Err(e) if refused(&e) => return Err(e),
            Err(e) => warn!("backup: {}: changes not listed, listing it whole: {}", mailbox, e),
        }
    }
    listing(pool, &ctx.account, mailbox, LIST_WAIT).await.map(|listing| (listing, None))
}

/// Seconds a run waits for one folder's list.
const LIST_WAIT: u64 = 600;

fn refused(error: &str) -> bool {
    asks_to_slow_down(error) || imap::is_bandwidth_limited(error)
}

/// The kept list with what changed since, and the uids that did. `None`: only
/// a whole listing will do.
async fn changes_since(pool: &ImapPool, account: &ImapConfig, mailbox: &str, kept: &FolderList, wait: u64) -> Result<Option<(BackupListing, HashSet<u32>)>, String> {
    let Some(modseq) = kept.modseq else { return Ok(None) };
    let known: Arc<HashSet<u32>> = Arc::new(kept.rows.iter().map(|r| r.0).collect());
    let changes = pool
        .run_read(account, false, |mut session| {
            let (path, known, validity) = (mailbox.to_string(), Arc::clone(&known), kept.validity);
            async move {
                let what = format!("changes in {path}");
                let got = imap::bounded(&what, wait, abd_cmds::list_backup_changes(&mut session, &path, validity, modseq, &known)).await?;
                Ok((got, session, Some(path)))
            }
        })
        .await?;
    let Some((mut changes, held)) = changes else { return Ok(None) };
    let changed: HashSet<u32> = changes.rows.iter().map(|r| r.uid).collect();
    info!("backup: {}: {} messages new or changed since the last list", mailbox, changed.len());
    changes.rows.extend(kept.backup_rows().into_iter().filter(|r| !changed.contains(&r.uid)));
    changes.rows.retain(|r| held.as_ref().is_none_or(|held| held.contains(&r.uid)));
    changes.rows.sort_unstable_by_key(|r| r.uid);
    Ok(Some((changes, changed)))
}

/// The whole folder: with sizes, else uids and flags alone.
async fn listing(pool: &ImapPool, account: &ImapConfig, mailbox: &str, wait: u64) -> Result<BackupListing, String> {
    let what = format!("UID FETCH 1:* {mailbox}");
    // Read-only, so a socket that died is asked again on a new one.
    let listed = pool
        .run_read(account, false, |mut session| {
            let (path, what) = (mailbox.to_string(), what.clone());
            async move {
                let listing = imap::bounded(&what, wait, abd_cmds::list_backup_rows(&mut session, &path)).await?;
                Ok((listing, session, Some(path)))
            }
        })
        .await;
    match listed {
        Err(e) if e.starts_with("UID FETCH") && !refused(&e) => {
            warn!("backup: {}: not listed with sizes, asking for uids and flags alone: {}", mailbox, e);
        }
        other => return other,
    }
    let (validity, rows) = pool
        .run_read(account, false, |mut session| {
            let (path, what) = (mailbox.to_string(), what.clone());
            async move {
                let rows = imap::bounded(&what, wait, imap::search_all_uid_flags_in_generation(&mut session, &path)).await?;
                Ok((rows, session, Some(path)))
            }
        })
        .await?;
    let rows = rows.into_iter().map(|(uid, flags)| BackupRow { uid, size: 0, gm_msgid: None, flags }).collect();
    Ok(BackupListing { validity, modseq: None, rows })
}

/// Compares the vault's copies with the server's sizes and the backup
/// folder's with the vault's. A damaged backup copy is written again here.
/// `None`: the backup folder hung.
async fn compare_sizes(ctx: &BackupRunContext, mailbox: &str, rows: Vec<(u32, u32)>) -> Result<Option<(Vec<u32>, Vec<u32>)>, String> {
    let dir = crate::message_store::mailbox_dir(&ctx.archive_ctx.root, &ctx.account_id, mailbox);
    let mirror = ctx.live_mirror().map(|root| Ok::<_, String>((PathBuf::from(root), crate::maildir::mirror_cur(Path::new(root), &ctx.account.email, mailbox)?))).transpose()?;
    let (run, name) = (ctx.clone(), mailbox.to_string());
    let archive = ctx.plan.archive;
    ctx.on_drive("size check", move |steps| {
        // An archive is its own first copy.
        let (vault, mirror) = match mirror {
            Some((_, cur)) if archive => (crate::maildir::mirror_file_map(&cur), None),
            _ if archive => return Default::default(),
            mirror => (crate::message_store::raw_paths_at(&dir), mirror),
        };
        let copies = mirror.as_ref().map(|(_, dir)| crate::maildir::mirror_file_map(dir)).unwrap_or_default();
        let size_of = |path: &Path, wanted: u64| crate::records::drive::mail_size(path, wanted);
        let (mut good, mut damaged) = (Vec::new(), Vec::new());
        let total = rows.len();
        for (done, (uid, size)) in rows.into_iter().enumerate() {
            if (steps.stop)() {
                break;
            }
            (steps.step)();
            if !run.drive_stuck() {
                run.verifying(&name, done, total);
            }
            // Gone or renamed since: the next run looks again.
            let Some((path, held)) = vault.get(&uid).and_then(|path| Some((path, size_of(path, u64::from(size))?))) else { continue };
            if held != u64::from(size) {
                damaged.push(uid);
                continue;
            }
            let bad_copy = copies.get(&uid).filter(|copy| size_of(copy, held).is_some_and(|len| len != held));
            if let (Some(copy), Some((root, _))) = (bad_copy, &mirror) {
                warn!("backup: {}: the backup copy of UID {} is damaged, writing it again", name, uid);
                let again = std::fs::read(path).map_err(|e| e.to_string()).and_then(|raw| {
                    crate::mirror_mutation::mutate_at(root, copy, |copy| crate::records::drive::put_again(copy, copy, &raw))
                });
                if again.is_err() {
                    continue;
                }
            }
            good.push(uid);
        }
        (good, damaged)
    })
    .await
}

#[allow(clippy::too_many_arguments)]
fn kept_list(
    ctx: &BackupRunContext,
    validity: Option<u32>,
    modseq: Option<u64>,
    since: i64,
    listed: i64,
    asked: i64,
    rows: &[BackupRow],
    compared: &HashMap<u32, u32>,
) -> FolderList {
    let row = |r: &BackupRow| (r.uid, r.size, r.gm_msgid.unwrap_or(0), marks_of(&r.flags, compared.contains_key(&r.uid)));
    FolderList { validity, mirror: ctx.mirror_root.clone(), since, modseq, listed, asked, rows: rows.iter().map(row).collect() }
}

/// Keeps the list for the next run. A failure costs that run a head start.
async fn save_list(ctx: &BackupRunContext, dir: &Path, list: FolderList) {
    let (gate, dir) = (ctx.archive_ctx.gate.clone(), dir.to_path_buf());
    let saved = tokio::task::spawn_blocking(move || {
        let json = serde_json::to_vec(&list).map_err(|e| e.to_string())?;
        gate(&mut || {
            std::fs::create_dir_all(&dir).and_then(|()| crate::fsx::write_atomic(&dir.join(LIST_FILE), &json)).map_err(|e| e.to_string())
        })
    })
    .await;
    if let Err(e) = saved.map_err(|e| e.to_string()).and_then(|r| r) {
        warn!("backup: the folder's list was not kept: {e}");
    }
}

/// Written as the run goes: an app that quits after hours keeps them.
async fn append_entries(ctx: &BackupRunContext, mailbox: &str, entries: &mut Vec<serde_json::Value>) {
    // An entry says that this computer has the message.
    if entries.is_empty() || ctx.plan.archive {
        entries.clear();
        return;
    }
    let json = serde_json::Value::Array(std::mem::take(entries)).to_string();
    let (archive, account, name) = (Arc::clone(&ctx.archive_ctx), ctx.account_id.clone(), mailbox.to_string());
    let written = tokio::task::spawn_blocking(move || (archive.sinks.custody_append)(&account, &name, json)).await;
    if let Err(e) = written.map_err(|e| e.to_string()).and_then(|r| r) {
        warn!("backup: {}: custody write failed: {}", mailbox, e);
    }
}

fn emit_count(ctx: &BackupRunContext, mailbox: &str, out: &ImapFolderOutcome, left: usize, slow_drive_ms: Option<u64>) {
    archive::emit(&ctx.archive_ctx, ArchiveProgress {
        total: out.backed_up + out.errors + left,
        completed: out.backed_up,
        errors: out.errors,
        active: left > 0,
        last_error: None,
        last_uid: None,
        gone: Vec::new(),
        external_copy_failures: out.external_failures,
        bandwidth_limited: false,
        slow_drive_ms,
        operation: "backup",
        account_id: ctx.account_id.clone(),
        mailbox: mailbox.to_string(),
    });
}

// ── One request ─────────────────────────────────────────────────────────────

async fn request(
    ctx: BackupRunContext,
    shared: Arc<Shared>,
    mailbox: String,
    validity: Option<u32>,
    mut fetch: Vec<Want>,
    copy: Vec<(Want, Copy)>,
    lane: Lane,
) -> Done {
    let mut done = Done { validity, ..Default::default() };
    // The drive is struggling: hammering it is how a backup loses its
    // connections.
    if shared.pace.slow().is_some() {
        tokio::time::sleep(Duration::from_secs(SLOW_DRIVE_PAUSE_SECS)).await;
    }
    for (want, source) in copy {
        if done.broken.is_some() {
            break;
        }
        match read_copy(&ctx, &want, source).await {
            Some(raw) => {
                let flags = want.flags.clone();
                store(&ctx, &shared, &mailbox, &want, raw, flags, want.size > 0, &mut done).await;
            }
            None => {
                let mut gmail = lock(&shared.gmail);
                gmail.saved.remove(&want.gm);
                if gmail.fetching.insert(want.gm) {
                    fetch.push(want);
                } else {
                    done.again.push(want);
                }
            }
        }
    }
    let claimed = fetch.clone();
    let mut groups = if fetch.is_empty() { Vec::new() } else { vec![fetch] };
    while let Some(group) = groups.pop() {
        if ctx.cancel.load(Ordering::Relaxed) || done.broken.is_some() {
            done.again.extend(group);
            continue;
        }
        let bodies = match bodies(&ctx, &mailbox, validity, &group).await {
            Ok(bodies) => bodies,
            Err(e) if e.contains(VALIDITY_CHANGED) => {
                done.recreated = group.into_iter().chain(groups.drain(..).flatten()).collect();
                break;
            }
            Err(e) if asks_to_slow_down(&e) || imap::is_bandwidth_limited(&e) => {
                done.again.extend(group);
                done.again.extend(groups.drain(..).flatten());
                if asks_to_slow_down(&e) && shared.lanes.narrow(lane.width) {
                    tokio::time::sleep(SLOW_DOWN_PAUSE).await;
                } else {
                    done.limited = true;
                }
                break;
            }
            // One message the server chokes on must not cost the others.
            Err(_) if group.len() > 1 => {
                groups.extend(group.into_iter().rev().map(|want| vec![want]));
                continue;
            }
            Err(e) => {
                done.failed.push((group[0].uid, format!("IMAP fetch failed: {e}")));
                continue;
            }
        };
        let mut bodies: HashMap<u32, Body> = bodies.into_iter().map(|b| (b.0, b)).collect();
        for want in group {
            if done.broken.is_some() {
                break;
            }
            let Some((_, raw, flags)) = bodies.remove(&want.uid) else {
                done.gone.push(want.uid);
                continue;
            };
            match settle_size(&ctx, &shared, &mailbox, validity, &want, raw).await {
                Ok(Some((raw, sized))) => store(&ctx, &shared, &mailbox, &want, raw, flags, sized, &mut done).await,
                Ok(None) => done.left.push(want.uid),
                Err(e) => done.failed.push((want.uid, e)),
            }
        }
    }
    release(&shared, &claimed);
    drop(lane);
    done
}

/// The message as another folder holds it, when it is whole.
async fn read_copy(ctx: &BackupRunContext, want: &Want, copy: Copy) -> Option<Vec<u8>> {
    let (mailbox, uid, ours) = match copy {
        Copy::Archive(path) => return ctx.on_drive("message read", move |_| std::fs::read(path).ok().and_then(crate::records::drive::open)).await.ok()??,
        Copy::Vault(mailbox, uid, ours) => (mailbox, uid, ours),
    };
    let raw = read_vault(ctx, &mailbox, uid).await.ok()??;
    (ours || raw.len() == want.size as usize).then_some(raw)
}

async fn read_vault(ctx: &BackupRunContext, mailbox: &str, uid: u32) -> Result<Option<Vec<u8>>, String> {
    let (archive, account, name) = (Arc::clone(&ctx.archive_ctx), ctx.account_id.clone(), mailbox.to_string());
    tokio::task::spawn_blocking(move || {
        // A verified folder answers from its listing.
        let path = match archive.registry.resolve(&archive.root, &account, &name, uid) {
            Some(path) => path?,
            None => crate::message_store::raw_path(&archive.root, &account, &name, uid)?,
        };
        crate::message_store::read_path(&path).ok()
    })
    .await
    .map_err(|e| format!("reading UID {uid} panicked: {e}"))
}

async fn bodies(ctx: &BackupRunContext, mailbox: &str, validity: Option<u32>, group: &[Want]) -> Result<Vec<Body>, String> {
    let uids: Vec<u32> = group.iter().map(|w| w.uid).collect();
    let bytes: u64 = group.iter().map(|w| u64::from(w.size)).sum();
    let what = format!("UID FETCH of {} messages", uids.len());
    ctx.archive_ctx
        .pool
        .run_read(&ctx.account, false, |mut session| {
            let (uids, path, what) = (uids.clone(), mailbox.to_string(), what.clone());
            async move {
                // Bounded: a socket dropped in silence never answers.
                let got = imap::bounded(&what, 60 + bytes / SLOWEST, abd_cmds::fetch_bodies(&mut session, &path, &uids, validity)).await?;
                Ok((got, session, Some(path)))
            }
        })
        .await
}

/// A body whose length is the server's size is whole. One of another length is
/// asked for once more: the same length again means the server is wrong about
/// the size, which some are. `None`: the copy that is here is as good as it gets.
async fn settle_size(ctx: &BackupRunContext, shared: &Shared, mailbox: &str, validity: Option<u32>, want: &Want, raw: Vec<u8>) -> Result<Option<(Vec<u8>, bool)>, String> {
    if want.damaged {
        let held = if ctx.plan.archive { plan::read_archived(ctx, mailbox, want.uid).await? } else { read_vault(ctx, mailbox, want.uid).await? };
        if let Some(held) = held {
            // An encrypted copy says the size and the hash of what is in it.
            let sealed = crate::records::keys::outside(&held);
            if sealed.as_ref().map_or(held.len() as u64, |o| o.size) == raw.len() as u64 {
                shared.wrong_sizes.fetch_add(1, Ordering::Relaxed);
                return Ok(None);
            }
            // An old import can sit under a uid of the server's: it may be
            // the only copy of another message.
            let id = crate::maildir::message_id_in(&raw);
            if sealed.is_none() && !raw.starts_with(&held) && (id.is_none() || id != crate::maildir::message_id_in(&held)) {
                return Err(format!("An email in {mailbox} was not saved: another email is saved under its number ({})", want.uid));
            }
        }
    }
    if want.size == 0 || raw.len() == want.size as usize || !shared.sizes_count() {
        return Ok(Some((raw, want.size > 0)));
    }
    let again = bodies(ctx, mailbox, validity, std::slice::from_ref(want)).await?;
    let Some((_, second, _)) = again.into_iter().next() else { return Ok(Some((raw, false))) };
    if second.len() == raw.len() {
        shared.wrong_sizes.fetch_add(1, Ordering::Relaxed);
        return Ok(Some((raw, true)));
    }
    if second.len() == want.size as usize {
        return Ok(Some((second, true)));
    }
    Err(format!("UID {} came back with two different sizes", want.uid))
}

async fn store(ctx: &BackupRunContext, shared: &Shared, mailbox: &str, want: &Want, raw: Vec<u8>, flags: Vec<String>, sized: bool, done: &mut Done) {
    let uid = want.uid;
    if ctx.plan.archive {
        match plan::store_archived(ctx, mailbox, uid, raw, &crate::vault_flags::store_flags(&flags), want.damaged).await {
            Ok(path) => {
                if !want.damaged {
                    ctx.email_saved(want.gm, true);
                }
                if want.gm != 0 {
                    lock(&shared.gmail).saved.insert(want.gm, Copy::Archive(path));
                }
                done.saved.push((uid, serde_json::Value::Null, sized));
            }
            Err(e) => done.broken = Some(e),
        }
        return;
    }
    let stored = async {
        let mirror = ctx.live_mirror().map(|root| Ok::<_, String>((PathBuf::from(root), crate::maildir::mirror_cur(Path::new(root), &ctx.account.email, mailbox)?))).transpose()?;
        let (raw, flags, entry) = tokio::task::spawn_blocking(move || {
            let entry = archive::custody_entry_from_raw(uid, &raw, &flags);
            (raw, flags, entry)
        })
        .await
        .map_err(|e| format!("reading UID {uid} panicked: {e}"))?;
        // Never in the backup folder yet: the pre-sync brought what was there
        // into the vault.
        let copied = mirror.is_some() || ctx.mirror_root.is_none();
        let to = StoreTo { mirror, replace: want.damaged, ..Default::default() };
        store_fetched(&ctx.archive_ctx, &ctx.account_id, mailbox, uid, raw, flags, entry, to, &shared.pace, None).await.map(|entry| (entry, copied))
    }
    .await;
    match stored {
        Ok((mut entry, copied)) => {
            let why = entry.as_object_mut().and_then(|e| e.remove("_external_copy_error"));
            if entry["_external_copy_failed"] == true || !copied {
                ctx.not_copied(mailbox, uid, why.as_ref().and_then(|w| w.as_str()).unwrap_or(DRIVE_STUCK));
            }
            if !want.damaged {
                ctx.email_saved(want.gm, copied && entry["_external_copy_failed"] != true);
            }
            if want.gm != 0 {
                lock(&shared.gmail).saved.insert(want.gm, Copy::Vault(mailbox.into(), uid, true));
            }
            done.saved.push((uid, entry, sized));
        }
        Err(e) => done.failed.push((uid, e)),
    }
}
