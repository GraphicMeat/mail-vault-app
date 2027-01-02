//! Where a backup meets the records archive: every write, replacement and rename of a mail in the
//! backup folder goes through here. An account without records gets the plain file operation and
//! nothing else.
//!
//! In a run, what was written is noted in memory and goes to the log in batches: a line per mail,
//! each on disk before the next, would make a USB stick crawl. An app that is stopped in between
//! loses at most one batch of notes, never mail; [`settle`] finds those files and logs them. Outside
//! a run each mail is logged at once, and a mark on this computer asks the next run to settle.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use super::{check, folder_name, keys, seal::sha256, Archive, Event, Mail, E_FILES};
use crate::maildir;
use crate::pgp::StoredKey;

/// Notes per write of the log.
const BATCH: usize = 100;

/// Where this computer keeps its half of each archive.
pub fn app_dir() -> PathBuf {
    if let Some(dir) = APP_DIR.get() {
        return dir.clone();
    }
    #[cfg(test)]
    return std::env::temp_dir().join(format!("mailvault-records-test-{}", std::process::id()));
    #[cfg(not(test))]
    crate::paths::app_data_dir().unwrap_or_default()
}

static APP_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Another place than the app's own folder, for a test process. The first call counts.
pub fn use_app_dir(dir: &Path) {
    let _ = APP_DIR.set(dir.to_path_buf());
}

fn guard<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// An account's archive on a drive that is being written to.
struct Place {
    archive: Archive,
    lock: Option<keys::Lock>,
    keeping: bool,
    /// Opened inside a run: the log says so itself, and an unended run is settled.
    in_run: bool,
    notes: Mutex<Notes>,
}

#[derive(Default)]
struct Notes {
    events: Vec<Event>,
    /// Notes wait for a whole batch. Never outside a run, nor once [`forget`] let go of the place.
    batch: bool,
}

impl Place {
    /// `<root>/<email>/<folder>/cur/<file>` as the log names it.
    fn key(&self, path: &Path) -> Option<(String, u32)> {
        let uid = maildir::mirror_filename_uid(path.file_name()?.to_str()?)?;
        let folder = check::folder_of(&self.archive.root.join(&self.archive.email), path.parent()?)?;
        Some((folder, uid))
    }

    fn note(&self, events: impl IntoIterator<Item = Event>) -> Result<(), String> {
        let mut notes = guard(&self.notes);
        notes.events.extend(events);
        if notes.batch && notes.events.len() < BATCH {
            return Ok(());
        }
        self.write_notes(&mut notes)
    }

    fn flush(&self) -> Result<(), String> {
        self.write_notes(&mut guard(&self.notes))
    }

    fn write_notes(&self, notes: &mut Notes) -> Result<(), String> {
        self.archive.append(&notes.events)?;
        notes.events.clear();
        Ok(())
    }

    /// The hash the log has for a mail, its unwritten notes included.
    fn logged(&self, key: &(String, u32)) -> Result<Option<String>, String> {
        self.flush()?;
        Ok(self.archive.records()?.kept.get(key).map(|k| k.mail.sha256.clone()))
    }

    fn write(&self, dst: &Path, raw: &[u8]) -> Result<Option<Mail>, String> {
        if self.keeping && !self.in_run {
            self.archive.mark_unsettled()?;
        }
        let file = self.lock.as_ref().map(|lock| lock.wrap(raw)).transpose()?;
        crate::backup::write_durable(dst, file.as_deref().unwrap_or(raw)).map_err(|e| e.to_string())?;
        Ok(self.key(dst).map(|(folder, uid)| Archive::describe(&folder, uid, raw, file.as_deref())))
    }
}

/// What [`forget`] could not write is tried once more.
impl Drop for Place {
    fn drop(&mut self) {
        if let Err(e) = self.flush() {
            tracing::warn!("[records] notes not written: {e}");
        }
    }
}

type Places = HashMap<PathBuf, Option<Arc<Place>>>;

/// The archive each `cur` folder belongs to, so a write does not look for one every time.
fn places() -> MutexGuard<'static, Places> {
    static PLACES: OnceLock<Mutex<Places>> = OnceLock::new();
    guard(PLACES.get_or_init(Default::default))
}

/// Look again: before a run (another drive can stand under the same path), and after an archive
/// was made or changed.
pub fn forget(email: &str) {
    let mut all = places();
    // Under the lock, so nobody opens the archive again before its notes are in the log. A write
    // that still holds the place logs at once from here on.
    all.retain(|_, place| {
        let Some(place) = place.as_ref() else { return false };
        if place.archive.email != email {
            return true;
        }
        let mut notes = guard(&place.notes);
        notes.batch = false;
        if let Err(e) = place.write_notes(&mut notes) {
            tracing::warn!("[records] notes not written: {e}");
        }
        false
    });
}

/// Every note to its log.
pub fn flush() -> Result<(), String> {
    let open: Vec<Arc<Place>> = places().values().flatten().cloned().collect();
    open.iter().map(|place| place.flush()).fold(Ok(()), Result::and)
}

fn place(folder: &Path) -> Result<Option<Arc<Place>>, String> {
    if let Some(known) = places().get(folder) {
        return Ok(known.clone());
    }
    let mut found = None;
    for dir in folder.ancestors() {
        let (Some(root), Some(email)) = (dir.parent(), dir.file_name().and_then(|n| n.to_str())) else { continue };
        if !super::exists(root, email) {
            continue;
        }
        let open = places().values().flatten().find(|p| p.archive.root == root && p.archive.email == email).cloned();
        found = match open {
            Some(place) => Some(place),
            None => {
                let archive = Archive::find(&app_dir(), root, email)?.ok_or(E_FILES)?;
                let (lock, records) = (archive.mail_lock()?, archive.records()?);
                let notes = Mutex::new(Notes { events: Vec::new(), batch: records.run_open });
                Some(Arc::new(Place { archive, lock, keeping: records.keeping, in_run: records.run_open, notes }))
            }
        };
        break;
    }
    // A second thread may have opened it meanwhile: one of them holds the notes.
    let mut places = places();
    if let Some(ours) = &found {
        let other = places.values().flatten().find(|p| p.archive.root == ours.archive.root && p.archive.email == ours.archive.email).cloned();
        found = other.or(found);
    }
    Ok(places.entry(folder.to_path_buf()).or_insert(found).clone())
}

fn place_of(path: &Path) -> Result<Option<Arc<Place>>, String> {
    place(path.parent().ok_or(E_FILES)?)
}

/// Write a mail into the backup folder, encrypted when its archive has a password. Whole or not at
/// all. `plain` is how an account without records writes it.
pub fn put(dst: &Path, raw: &[u8], plain: impl FnOnce(&Path, &[u8]) -> std::io::Result<()>) -> Result<(), String> {
    let Some(place) = place_of(dst)? else { return plain(dst, raw).map_err(|e| e.to_string()) };
    let mail = place.write(dst, raw)?;
    if place.keeping { place.note(mail.map(|mail| Event::Saved { mail })) } else { Ok(()) }
}

/// Write a mail again whose copy `old` is damaged. In an archive only the mail that was logged may
/// take its place; for anything else `old` is set aside beside the folder, never lost.
pub fn put_again(old: &Path, dst: &Path, raw: &[u8]) -> Result<(), String> {
    let remove_old = || if old == dst { Ok(()) } else { std::fs::remove_file(old).map_err(|e| e.to_string()) };
    let Some(place) = place_of(dst)? else {
        crate::fsx::write_atomic(dst, raw).map_err(|e| e.to_string())?;
        let _ = remove_old();
        return Ok(());
    };
    let key = place.key(old).ok_or(E_FILES)?;
    let was = std::fs::read(old).map(|raw| sha256(&raw)).unwrap_or_default();
    match place.logged(&key)? {
        Some(hash) if hash == sha256(raw) => {
            let mail = place.write(dst, raw)?;
            remove_old()?;
            place.note(mail.map(|mail| Event::Repaired { old: was, mail }))
        }
        _ => {
            let mailbox = old.parent().and_then(Path::parent).ok_or(E_FILES)?;
            let aside = mailbox.join(maildir::ORPHAN_DIR);
            std::fs::create_dir_all(&aside).map_err(|e| e.to_string())?;
            let to = maildir::free_orphan_path(&aside, &old.file_name().unwrap_or_default().to_string_lossy());
            std::fs::rename(old, &to).map_err(|e| e.to_string())?;
            renamed(old, &to)?;
            put(dst, raw, crate::fsx::write_atomic)
        }
    }
}

/// A mail's file moved to another number or folder.
pub fn renamed(from: &Path, to: &Path) -> Result<(), String> {
    let Some(place) = place_of(from)? else { return Ok(()) };
    let (Some((folder, uid)), Some((to, to_uid))) = (place.key(from), place.key(to)) else { return Ok(()) };
    if (&folder, uid) == (&to, to_uid) {
        return Ok(());
    }
    place.note([Event::Renamed { folder, uid, to, to_uid }])
}

/// Every file of the directory `from` stands in `to`.
pub fn files_moved(from: &Path, to: &Path) -> Result<(), String> {
    let Some(place) = place(from)? else { return Ok(()) };
    let base = place.archive.root.join(&place.archive.email);
    let (Some(folder), Some(to)) = (check::folder_of(&base, from), check::folder_of(&base, to)) else { return Ok(()) };
    place.note([Event::Moved { folder, to }])?;
    place.flush()
}

/// A mail folder (the one that holds `cur`) stands under another name, with the folders in it.
pub fn folder_moved(from: &Path, to: &Path) -> Result<(), String> {
    let Some(place) = place(from)? else { return Ok(()) };
    let base = place.archive.root.join(&place.archive.email);
    let name = |path: &Path| path.strip_prefix(&base).ok().map(|p| folder_name(&p.to_string_lossy()));
    let (Some(from), Some(to)) = (name(from), name(to)) else { return Ok(()) };
    place.flush()?;
    let records = place.archive.records()?;
    let folders: std::collections::BTreeSet<&str> = records.kept.keys().map(|(f, _)| f.as_str()).chain(records.folder_years.keys().map(String::as_str)).collect();
    let moved = folders.into_iter().filter_map(|folder| {
        let rest = folder.strip_prefix(from.as_str()).filter(|rest| rest.is_empty() || rest.starts_with('/'))?;
        Some(Event::Moved { folder: folder.to_string(), to: format!("{to}{rest}") })
    });
    place.archive.append(&moved.collect::<Vec<_>>())
}

// ── Reading a copy ───────────────────────────────────────────────────────────

/// The hash of the mail a file holds, encrypted or not.
pub fn mail_hash(file: &[u8]) -> String {
    keys::outside(file).map_or_else(|| sha256(file), |o| o.sha256)
}

/// `None` for a file that is not encrypted, or not whole.
fn outside(path: &Path) -> Option<keys::Outside> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let mut head = Vec::new();
    file.by_ref().take(1024).read_to_end(&mut head).ok()?;
    let outside = keys::outside(&head)?;
    let last = keys::last_line(&outside.sha256);
    let mut end = Vec::new();
    file.seek(SeekFrom::End(-(last.len() as i64))).ok()?;
    file.read_to_end(&mut end).ok()?;
    (end == last.as_bytes()).then_some(outside)
}

/// Whether the file is `raw`, or its encryption as this computer wrote it down.
pub fn proves(path: &Path, raw: &[u8]) -> bool {
    let Ok(file) = std::fs::read(path) else { return false };
    if file == raw {
        return true;
    }
    let same = || {
        let place = place_of(path).ok()??;
        place.flush().ok()?;
        let records = place.archive.records().ok()?;
        let kept = records.kept.get(&place.key(path)?)?;
        Some(kept.mail.sha256 == sha256(raw) && kept.mail.stored.as_deref() == Some(sha256(&file).as_str()))
    };
    same().unwrap_or(false)
}

/// The size of the mail in `path`, encrypted or not. `expected` is asked first: only a file of
/// another size is opened.
pub fn mail_size(path: &Path, expected: u64) -> Option<u64> {
    let len = std::fs::metadata(path).ok()?.len();
    if len == expected {
        return Some(len);
    }
    Some(outside(path).map_or(len, |o| o.size))
}

pub fn is_encrypted(path: &Path) -> bool {
    outside(path).is_some()
}

/// Whether the mail in `path` has this Message-ID (`maildir::read_message_id`'s form).
pub fn has_id(path: &Path, id: &str) -> bool {
    match outside(path) {
        Some(outside) => outside.id_sha256.as_deref() == Some(sha256(id.as_bytes()).as_str()),
        None => maildir::read_message_id(path).as_deref() == Some(id),
    }
}

fn open_keys() -> MutexGuard<'static, HashMap<String, StoredKey>> {
    static KEYS: OnceLock<Mutex<HashMap<String, StoredKey>>> = OnceLock::new();
    guard(KEYS.get_or_init(Default::default))
}

/// Mail of this archive opens until [`lock_all`] or the app ends.
pub fn keep_open(archive: &Archive, key: StoredKey) {
    open_keys().insert(archive.archive_id().to_string(), key);
}

pub fn open_key(archive: &Archive) -> Option<StoredKey> {
    open_keys().get(archive.archive_id()).cloned()
}

pub fn lock_all() {
    open_keys().clear();
}

/// The mail a file from the backup folder holds. `None`: encrypted, and its archive is not open.
pub fn open(file: Vec<u8>) -> Option<Vec<u8>> {
    if keys::outside(&file).is_none() {
        return Some(file);
    }
    let keys: Vec<StoredKey> = open_keys().values().cloned().collect();
    keys.iter().find_map(|key| keys::unwrap(&file, key).ok())
}

// ── Around a run ─────────────────────────────────────────────────────────────

/// A backup begins. An earlier one that never ended, or a job that was stopped, left files the log
/// does not know: they are logged first. `false`: the account keeps no records here.
pub fn begin(root: &Path, email: &str, step: impl FnMut(usize, usize) -> bool) -> Result<bool, String> {
    let handle = crate::mirror_mutation::MirrorRoot::resolve(root)?;
    forget(email);
    let Some(archive) = Archive::find(&app_dir(), handle.path(), email)? else { return Ok(false) };
    archive.mail_lock()?;
    let records = archive.records()?;
    if records.run_open || archive.is_unsettled() || (records.keeping && !records.settled) || plain_left(&archive)? > 0 {
        settle(root, email, step)?;
    }
    if records.keeping {
        archive.append(&[Event::RunStarted {}])?;
        forget(email);
    }
    Ok(records.keeping)
}

/// It ended: how many it saved, how many failed and why.
pub fn end(root: &Path, email: &str, saved: usize, failed: usize, why: Option<&str>) -> Result<(), String> {
    let handle = crate::mirror_mutation::MirrorRoot::resolve(root)?;
    flush()?;
    let Some(archive) = Archive::find(&app_dir(), handle.path(), email)? else { return Ok(()) };
    forget(email);
    let ended = Event::RunEnded { ok: why.is_none() && failed == 0, saved, failed };
    let why = why.map(|why| Event::Failed { folder: String::new(), uid: None, why: why.to_string() });
    archive.append(&why.into_iter().chain([ended]).collect::<Vec<_>>())?;
    forget(email);
    Ok(())
}

// ── The log and the drive ──────────────────────────────────────────────────────────────

/// Bring the log and the drive together: files the log does not know are logged, and mail that is
/// still readable in an archive with a password is encrypted. `step(done, total)` answers whether
/// to go on. How many mails the archive holds then.
pub fn settle(root: &Path, email: &str, mut step: impl FnMut(usize, usize) -> bool) -> Result<usize, String> {
    let handle = crate::mirror_mutation::MirrorRoot::resolve(root)?;
    forget(email);
    let Some(archive) = Archive::find(&app_dir(), handle.path(), email)? else { return Ok(0) };
    let records = archive.records()?;
    let lock = archive.mail_lock()?;
    // A look that is stopped is asked for again by the next run.
    archive.mark_unsettled()?;
    let on_drive = check::files_on_drive(&handle.path().join(email)).map_err(|e| format!("records: {e}"))?;
    let mut gone: HashMap<String, (String, u32)> = records.kept.iter().filter(|(key, _)| !on_drive.contains_key(*key)).map(|(key, k)| (k.mail.sha256.clone(), key.clone())).collect();
    let mut work: Vec<_> = on_drive
        .into_iter()
        .filter(|(key, _)| match records.kept.get(key) {
            None => records.keeping,
            Some(kept) => lock.is_some() && kept.mail.stored.is_none(),
        })
        .collect();
    work.sort();
    let total = work.len();
    let mut events = Vec::new();
    let mut finished = true;
    for (done, ((folder, uid), paths)) in work.into_iter().enumerate() {
        if !step(done, total) {
            finished = false;
            break;
        }
        let known = records.kept.get(&(folder.clone(), uid));
        for path in paths {
            // One file each time: whoever waits for the drive gets a turn between two.
            handle.mutate(|_| {
                if let (Some(kept), Some(lock)) = (known, &lock) {
                    return match archive.encrypt_file(lock, &kept.mail, &path) {
                        // The check names a changed file; it stays as it is.
                        Err(e) if e == check::E_CHANGED => Ok(()),
                        other => other.map(|_| ()),
                    };
                }
                let raw = std::fs::read(&path).map_err(|e| format!("records: {e}"))?;
                let mail = match (keys::outside(&raw), &lock) {
                    (Some(outside), _) => Mail { sha256: outside.sha256, size: outside.size, stored: Some(sha256(&raw)), ..Archive::describe(&folder, uid, &raw, None) },
                    (None, Some(lock)) => {
                        let file = lock.wrap(&raw)?;
                        crate::backup::write_durable(&path, &file).map_err(|e| crate::fsx::io_failure("records", &e))?;
                        Archive::describe(&folder, uid, &raw, Some(&file))
                    }
                    (None, None) => Archive::describe(&folder, uid, &raw, None),
                };
                if let Some((from, old_uid)) = gone.remove(&mail.sha256) {
                    events.push(Event::Renamed { folder: from, uid: old_uid, to: folder.clone(), to_uid: uid });
                    if records.kept.values().any(|k| k.mail.sha256 == mail.sha256 && k.mail.stored != mail.stored) {
                        events.push(Event::Encrypted { mail });
                    }
                } else {
                    events.push(Event::Found { mail });
                }
                Ok(())
            })?;
        }
        if events.len() >= BATCH {
            archive.append(&events)?;
            events.clear();
        }
    }
    archive.append(&events)?;
    let records = archive.records()?;
    if finished && records.keeping && !records.settled {
        archive.append(&[Event::Complete {}])?;
    }
    if finished {
        archive.clear_unsettled();
    }
    Ok(records.kept.len())
}

/// Delete the mail of these log lines, each only when its period is over and no hold is on. How
/// many are gone.
pub fn delete_expired(root: &Path, email: &str, lines: &HashSet<u64>, mut step: impl FnMut(usize, usize) -> bool) -> Result<usize, String> {
    let handle = crate::mirror_mutation::MirrorRoot::resolve(root)?;
    forget(email);
    let archive = Archive::find(&app_dir(), handle.path(), email)?.ok_or(E_FILES)?;
    let records = archive.records()?;
    let mut by_folder: std::collections::BTreeMap<String, Vec<u32>> = Default::default();
    for kept in records.expired(super::today()).into_iter().filter(|k| lines.contains(&k.line)) {
        by_folder.entry(kept.mail.folder.clone()).or_default().push(kept.mail.uid);
    }
    let total = by_folder.values().map(Vec::len).sum();
    let files = check::files_on_drive(&handle.path().join(email)).map_err(|e| format!("records: {e}"))?;
    let mut gone = 0;
    for (folder, uids) in by_folder {
        for batch in uids.chunks(BATCH) {
            if !step(gone, total) {
                return Ok(gone);
            }
            let allowed = may_delete(handle.path(), email, &folder, batch, false)?;
            handle.mutate(|_| {
                for uid in batch.iter().filter(|uid| allowed.contains(uid)) {
                    for path in files.get(&(folder.clone(), *uid)).into_iter().flatten() {
                        std::fs::remove_file(path).map_err(|e| crate::fsx::io_failure("records", &e))?;
                    }
                    gone += 1;
                }
                Ok(())
            })?;
        }
    }
    step(gone, total);
    Ok(gone)
}

/// The uids of a folder that were deleted after their period: the server or this computer may
/// still have them, and a backup must leave them there.
pub fn deleted_in(cur: &Path) -> HashSet<u32> {
    let records = || {
        let place = place(cur).ok()??;
        let folder = check::folder_of(&place.archive.root.join(&place.archive.email), cur)?;
        let records = place.archive.records().ok()?;
        Some(records.deleted.iter().filter(|(f, _)| *f == folder).map(|(_, uid)| *uid).collect())
    };
    records().unwrap_or_default()
}

/// How many mails still wait to be encrypted, for a screen.
pub fn plain_left(archive: &Archive) -> Result<usize, String> {
    Ok(if archive.has_password() { archive.records()?.kept.values().filter(|k| k.mail.stored.is_none()).count() } else { 0 })
}

// ── Deleting ─────────────────────────────────────────────────────────────────

/// Which of `uids` may be deleted from `mailbox`, written to the log before the files go. The rest
/// is still to be kept, or the archive cannot be read: then nothing may be deleted. `never`: the
/// folder keeps everything (archive mode).
pub fn may_delete(root: &Path, email: &str, mailbox: &str, uids: &[u32], never: bool) -> Result<HashSet<u32>, String> {
    if !super::exists(root, email) {
        return Ok(if never { HashSet::new() } else { uids.iter().copied().collect() });
    }
    flush()?;
    let guard = super::Guard::load(&app_dir(), root, email)?;
    let (refused, free): (Vec<u32>, Vec<u32>) = uids.iter().partition(|uid| if never { guard.knows(mailbox, **uid) } else { guard.refuses(mailbox, **uid).is_some() });
    let free = if never { Vec::new() } else { free };
    guard.note(mailbox, &free, &refused)?;
    Ok(free.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder renamed right after `forget` asks the log which mail it holds.
    #[test]
    fn a_forgotten_place_has_its_notes_in_the_log_whoever_still_holds_it() {
        let tmp = tempfile::tempdir().unwrap();
        let (email, root) = ("forgotten@x.test", tmp.path());
        let archive = Archive::create(&app_dir(), root, email, &super::super::seal::new_code()).unwrap();
        begin(root, email, |_, _| true).unwrap();
        let path = |uid| root.join(email).join("INBOX/cur").join(maildir::mirror_filename(uid, &[]));
        std::fs::create_dir_all(path(1).parent().unwrap()).unwrap();
        put(&path(1), b"Subject: one\r\n\r\n", crate::fsx::write_atomic).unwrap();
        let writing = place_of(&path(1)).unwrap().unwrap();
        let logged = || archive.records().unwrap().kept.len();
        assert_eq!(logged(), 0, "a run notes in batches");

        forget(email);
        assert_eq!(logged(), 1);
        writing.note([Event::Saved { mail: Archive::describe("INBOX", 2, b"two", None) }]).unwrap();
        assert_eq!(logged(), 2, "a write that still held the place");
    }
}
