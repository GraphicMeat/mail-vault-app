//! Process-local exclusion for native mutations of an authorized mail mirror.
//! Resolve only an existing root. Hold no local vault lock while resolving or
//! waiting, and never acquire the flag writer from inside a mirror unit.
//!
//! The backup folder can be a slow drive or a cloud folder whose file provider
//! stops answering inside a system call. No unit can be interrupted there, so
//! the ones waiting behind it give up after `UNIT_LIMIT` instead of joining it.
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, OnceLock, Weak},
    time::{Duration, Instant},
};

/// A unit is one file. One that has run this long is stuck, not slow.
pub(crate) const UNIT_LIMIT: Duration = Duration::from_secs(120);

#[derive(Debug, Default)]
struct Turns {
    /// When the unit now running began.
    running: Option<Instant>,
    /// First come, first served: a run copying a whole folder takes a turn per
    /// file and would otherwise keep everyone else out.
    waiting: VecDeque<u64>,
    next: u64,
    /// Units that named no folder, and units per folder. A caller's listing of
    /// one folder is stale only after a unit that could have changed it.
    any: u64,
    folders: HashMap<PathBuf, u64>,
    #[cfg(test)]
    limit: Option<Duration>,
}

#[derive(Debug, Default)]
struct Exclusion {
    turns: Mutex<Turns>,
    changed: Condvar,
}

impl Exclusion {
    fn enter(&self) -> Result<Turn<'_>, String> {
        let mut turns = self.turns.lock().unwrap_or_else(|e| e.into_inner());
        let me = turns.next;
        turns.next += 1;
        turns.waiting.push_back(me);
        loop {
            if turns.running.is_none() && turns.waiting.front() == Some(&me) {
                turns.waiting.pop_front();
                turns.running = Some(Instant::now());
                return Ok(Turn(self));
            }
            #[cfg(test)]
            let limit = turns.limit.unwrap_or(UNIT_LIMIT);
            #[cfg(not(test))]
            let limit = UNIT_LIMIT;
            let left = turns.running.map_or(limit, |since| limit.saturating_sub(since.elapsed()));
            if left.is_zero() {
                turns.waiting.retain(|waiter| *waiter != me);
                self.changed.notify_all();
                return Err("Backup folder is not responding".into());
            }
            turns = self.changed.wait_timeout(turns, left).unwrap_or_else(|e| e.into_inner()).0;
        }
    }
}

/// The running unit. Dropped (a panic included), the next one enters.
struct Turn<'a>(&'a Exclusion);
impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.turns.lock().unwrap_or_else(|e| e.into_inner()).running = None;
        self.0.changed.notify_all();
    }
}

#[derive(Clone, Debug)]
pub struct MirrorRoot {
    path: PathBuf,
    mutation: Arc<Exclusion>,
}

impl MirrorRoot {
    pub fn resolve(root: &Path) -> Result<Self, String> {
        let path = std::fs::canonicalize(root).map_err(|e| format!("Backup folder unavailable: {e}"))?;
        if !path.is_dir() { return Err("Backup folder unavailable".into()); }
        static ROOTS: OnceLock<Mutex<HashMap<PathBuf, Weak<Exclusion>>>> = OnceLock::new();
        let mut roots = ROOTS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
        roots.retain(|_, value| value.strong_count() > 0);
        let mutation = roots.get(&path).and_then(Weak::upgrade).unwrap_or_else(|| {
            let mutation = Arc::new(Exclusion::default());
            roots.insert(path.clone(), Arc::downgrade(&mutation));
            mutation
        });
        Ok(Self { path, mutation })
    }

    /// Rebase a caller-derived path using the explicit original root. This
    /// never guesses a root from mailbox parents.
    pub fn rebase(&self, original_root: &Path, path: &Path) -> Result<PathBuf, String> {
        let relative = path.strip_prefix(original_root).map_err(|_| "Mirror path outside root".to_string())?;
        if relative.components().any(|c| !matches!(c, std::path::Component::Normal(_) | std::path::Component::CurDir)) {
            return Err("Mirror path outside root".into());
        }
        Ok(self.path.join(relative))
    }

    pub fn path(&self) -> &Path { &self.path }

    /// One bounded, synchronous mirror-only unit that may touch any folder.
    /// Non-reentrant. The handle's strong Arc lives throughout waiting and
    /// mutation; map locks never do. Each unit refuses a root that
    /// disappeared since resolution.
    pub fn mutate<T>(&self, work: impl FnOnce(&Path) -> Result<T, String>) -> Result<T, String> {
        self.unit(None, |path, _| work(path))?
    }
    pub(crate) fn same_guard(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.mutation, &other.mutation)
    }

    /// `mutate` for a unit that touches `folder`'s files alone. A caller-owned
    /// listing of the folder stays good while the revision it is handed is one
    /// past the last it saw: units in other folders never move it. They used
    /// to, and two folders backing up side by side each read the other's whole
    /// directory again for every file.
    pub(crate) fn mutate_versioned<T>(&self, folder: &Path, work: impl FnOnce(&Path, u64) -> T) -> Result<T, String> {
        self.unit(Some(folder), work)
    }

    fn unit<T>(&self, folder: Option<&Path>, work: impl FnOnce(&Path, u64) -> T) -> Result<T, String> {
        let _turn = self.mutation.enter()?;
        // A retained handle does not authorize recreating a drive that went
        // away between units. Check under exclusion before any nested mkdir.
        if !self.path.is_dir() { return Err("Backup folder unavailable".into()); }
        let before = {
            let mut turns = self.mutation.turns.lock().unwrap_or_else(|e| e.into_inner());
            let any = turns.any;
            match folder {
                Some(folder) => {
                    let units = turns.folders.entry(folder.to_path_buf()).or_default();
                    *units += 1;
                    any + *units - 1
                }
                None => {
                    turns.any += 1;
                    any
                }
            }
        };
        Ok(work(&self.path, before))
    }

    #[cfg(test)]
    pub(crate) fn give_up_after(&self, limit: Duration) {
        self.mutation.turns.lock().unwrap().limit = Some(limit);
    }
}

/// One unit in the folder `path`, for helpers carrying an explicit root and a
/// derived path.
pub fn mutate_at<T>(root: &Path, path: &Path, work: impl FnOnce(&Path) -> Result<T, String>) -> Result<T, String> {
    let handle = MirrorRoot::resolve(root)?;
    let path = handle.rebase(root, path)?;
    handle.mutate_versioned(&path, |_, _| work(&path))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mirror_exclusion_aliases_share_identity_and_roots_are_independent() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let root = MirrorRoot::resolve(a.path()).unwrap();
        let alias = MirrorRoot::resolve(&a.path().join(".")).unwrap();
        let other = MirrorRoot::resolve(b.path()).unwrap();
        assert!(Arc::ptr_eq(&root.mutation, &alias.mutation));
        assert!(!Arc::ptr_eq(&root.mutation, &other.mutation));
        root.mutate(|_| {
            assert!(alias.mutation.turns.lock().unwrap().running.is_some());
            other.mutate(|path| std::fs::write(path.join("independent"), b"ok").map_err(|e| e.to_string())).unwrap();
            Ok(())
        }).unwrap();
        let nested = a.path().join("me@test/Projects/Sub/cur");
        assert_eq!(root.rebase(a.path(), &nested).unwrap(), root.path().join("me@test/Projects/Sub/cur"));
        assert!(root.rebase(a.path(), &a.path().join("../outside")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn mirror_exclusion_symlink_root_uses_canonical_identity() {
        let base = tempfile::tempdir().unwrap();
        let actual = base.path().join("actual");
        std::fs::create_dir(&actual).unwrap();
        let alias = base.path().join("alias");
        std::os::unix::fs::symlink(&actual, &alias).unwrap();
        let a = MirrorRoot::resolve(&actual).unwrap();
        let b = MirrorRoot::resolve(&alias).unwrap();
        assert!(Arc::ptr_eq(&a.mutation, &b.mutation));
    }

    #[test]
    fn mirror_exclusion_missing_root_is_not_created() {
        let base = tempfile::tempdir().unwrap();
        let missing = base.path().join("absent-drive");
        assert!(MirrorRoot::resolve(&missing).is_err());
        assert!(mutate_at(&missing, &missing.join("me@test/Nested/Sub/cur"), |p| {
            std::fs::create_dir_all(p).map_err(|e| e.to_string())
        }).is_err());
        assert!(!missing.exists());
    }

    /// A listing of one folder survives units in another, and only those.
    #[test]
    fn a_folder_revision_moves_with_its_own_units_and_unnamed_ones() {
        let dir = tempfile::tempdir().unwrap();
        let root = MirrorRoot::resolve(dir.path()).unwrap();
        let (a, b) = (dir.path().join("a/cur"), dir.path().join("b/cur"));
        let seen = |folder: &Path| root.mutate_versioned(folder, |_, revision| revision).unwrap();
        let first = seen(&a);
        seen(&b);
        seen(&b);
        assert_eq!(seen(&a), first + 1, "another folder's units left the listing good");
        root.mutate(|_| Ok(())).unwrap();
        assert_eq!(seen(&a), first + 3, "a unit that named no folder did not");
    }

    /// A file provider that never answers holds its unit for good. Everyone
    /// behind it must hear so, not wait with it.
    #[test]
    fn a_stuck_unit_does_not_hold_the_others() {
        let dir = tempfile::tempdir().unwrap();
        let root = MirrorRoot::resolve(dir.path()).unwrap();
        root.give_up_after(Duration::from_millis(100));
        let (entered_tx, entered) = std::sync::mpsc::channel();
        let (release, held) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|scope| {
            let stuck = root.clone();
            scope.spawn(move || stuck.mutate(|_| {
                entered_tx.send(()).unwrap();
                let _ = held.recv_timeout(Duration::from_secs(20));
                Ok(())
            }));
            entered.recv().unwrap();
            assert_eq!(root.mutate(|_| Ok(())), Err("Backup folder is not responding".to_string()));
            release.send(()).unwrap();
        });
        assert_eq!(root.mutate(|_| Ok(())), Ok(()), "it answers again once the unit is over");
    }

    /// A panic inside a unit ends it.
    #[test]
    fn a_unit_that_panics_lets_the_next_one_in() {
        let dir = tempfile::tempdir().unwrap();
        let root = MirrorRoot::resolve(dir.path()).unwrap();
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| root.mutate(|_| -> Result<(), String> { panic!("unit") })));
        assert_eq!(root.mutate(|_| Ok(())), Ok(()));
    }
}
