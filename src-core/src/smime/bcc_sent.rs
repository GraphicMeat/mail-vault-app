//! Which Bcc people already have their own copy of an encrypted mail (`smtp::deliver`), kept until the
//! mail itself is out. A send that broke half-way and is tried again, by itself or by the user, goes
//! on where it stopped and nobody gets it twice.

use super::contacts::{read_list, write_list, WRITE};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const FILE: &str = "smime-bcc-sent.json";
/// A mail nobody tried again for this long is not tried again.
const KEEP_SECS: i64 = 60 * 24 * 60 * 60;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Copy {
    message_id: String,
    to: String,
    at: i64,
}

pub fn has(dir: &Path, message_id: &str, to: &str) -> bool {
    read_list::<Copy>(&dir.join(FILE)).is_ok_and(|l| l.iter().any(|c| c.message_id == message_id && c.to.eq_ignore_ascii_case(to)))
}

/// `false`: it could not be kept, so a second try would send to `to` again.
pub fn add(dir: &Path, message_id: &str, to: &str, now: i64) -> bool {
    change(dir, |list| {
        list.retain(|c| c.at > now - KEEP_SECS);
        list.push(Copy { message_id: message_id.into(), to: to.into(), at: now });
    })
}

/// The mail is out: there is no second try to remember this for.
pub fn forget(dir: &Path, message_id: &str) {
    change(dir, |list| list.retain(|c| c.message_id != message_id));
}

fn change(dir: &Path, change: impl FnOnce(&mut Vec<Copy>)) -> bool {
    let _one = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let file = dir.join(FILE);
    // A file that does not read is only this list: starting it anew loses less than never keeping one.
    let mut list = read_list(&file).unwrap_or_default();
    change(&mut list);
    write_list(&file, &list).map_err(|e| tracing::warn!("[smime] {e}")).is_ok()
}
