//! Which interface MailVault opens with: today's, or the one built with Blood that lies in the same bundle (macOS).
//!
//! The choice is one small file, because it is read before anything else runs and both programs write it. A start of Blood
//! is marked in it until Blood has drawn: a Blood that never got that far is not tried again, so nobody is locked out.

use std::{fs, io, path::Path};

pub const FILE: &str = "interface";
/// The program beside ours in `Contents/MacOS`.
pub const PROGRAM: &str = "mailvault-blood";
const CHOSEN: &str = "blood";
/// Blood itself puts `CHOSEN` back after its first picture (blood/app/main.blood).
const STARTING: &str = "blood starting";
/// Blood found a new version: the next start is today's interface, which has the updater, and the one after is Blood again.
const UPDATING: &str = "blood updates";

fn read(data: &Path) -> String {
    fs::read_to_string(data.join(FILE)).unwrap_or_default().trim().to_string()
}

/// Whether the person chose Blood.
pub fn is_blood(data: &Path) -> bool {
    matches!(read(data).as_str(), CHOSEN | STARTING | UPDATING)
}

pub fn choose(data: &Path, blood: bool) -> io::Result<()> {
    if blood {
        return crate::fsx::write_durable(&data.join(FILE), CHOSEN.as_bytes());
    }
    match fs::remove_file(data.join(FILE)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Called at the very start, before `hands_over`: whether today's interface opens this once to install an update.
pub fn opens_to_update(data: &Path) -> bool {
    read(data) == UPDATING && choose(data, true).is_ok()
}

/// Called at the very start: true when Blood has to take over now. Without `can_run` the choice is kept for a start that can.
pub fn hands_over(data: &Path, can_run: bool) -> bool {
    match read(data).as_str() {
        CHOSEN if can_run => crate::fsx::write_durable(&data.join(FILE), STARTING.as_bytes()).is_ok(),
        STARTING => {
            let _ = choose(data, false);
            false
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn todays_interface_until_someone_chooses_blood_and_again_after() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!is_blood(dir.path()) && !hands_over(dir.path(), true));
        choose(dir.path(), true).unwrap();
        assert!(is_blood(dir.path()) && hands_over(dir.path(), true));
        choose(dir.path(), false).unwrap();
        assert!(!is_blood(dir.path()) && !hands_over(dir.path(), true));
        choose(dir.path(), false).unwrap();
    }

    #[test]
    fn todays_interface_opens_once_to_update_and_then_blood_again() {
        let dir = tempfile::tempdir().unwrap();
        choose(dir.path(), true).unwrap();
        assert!(!opens_to_update(dir.path()));
        fs::write(dir.path().join(FILE), UPDATING).unwrap();
        assert!(is_blood(dir.path()) && opens_to_update(dir.path()));
        assert!(!opens_to_update(dir.path()) && hands_over(dir.path(), true));
    }

    #[test]
    fn a_blood_that_never_drew_is_not_tried_again() {
        let dir = tempfile::tempdir().unwrap();
        choose(dir.path(), true).unwrap();
        assert!(hands_over(dir.path(), true));
        assert!(!hands_over(dir.path(), true));
        assert!(!is_blood(dir.path()));
    }

    #[test]
    fn a_blood_that_drew_opens_every_time() {
        let dir = tempfile::tempdir().unwrap();
        choose(dir.path(), true).unwrap();
        for _ in 0..3 {
            assert!(hands_over(dir.path(), true));
            fs::write(dir.path().join(FILE), "blood").unwrap();
        }
    }

    #[test]
    fn where_it_cannot_run_the_choice_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        choose(dir.path(), true).unwrap();
        assert!(!hands_over(dir.path(), false));
        assert!(is_blood(dir.path()));
    }
}
