//! Source guard: no daemon path reads a whole folder's headers in one hold of
//! the custody lock.
//!
//! Every custody.db reader and writer shares one connection behind one mutex.
//! A user's log showed it held 76 seconds by a reader that took every cached
//! header of an account and parsed it inside the hold, so every request the
//! app made timed out. `crate::custody::read_headers` reads a page per hold
//! and parses outside it.

use std::path::Path;

const WHOLE_FOLDER_READS: [&str; 19] = [
    "cache::all_headers(",
    "cache::message_id_map(",
    // Every entry of an account; `crate::custody::read_account_entries` pages it.
    "entries::entries_for_account(",
    // A folder's whole cache read in one hold; `crate::custody::load_headers` pages it.
    "load_headers(c, &account_id, &mailbox, None",
    "load_headers(c, account, &mailbox, None",
    "load_headers(c, account, folder, None",
    // Every uid of a folder; `crate::custody::list_cached_uids` pages it.
    "cache::list_uids(",
    // A folder's files listed under its mailbox lock, which opening it waits on.
    "|root| vault_files::list_on_disk(root,",
    // A folder's entries parsed in SQLite in one hold.
    "entries::local_sent_rows(c,",
    // Every row of a prune in one transaction; a sync deletes a chunk per hold.
    "cache::prune_headers(conn,",
    // The meta read through `load_meta` counts the folder's rows.
    "load_meta(conn, &self.account, &self.mailbox)",
    // A uid probe that listed the folder under the mailbox and custody locks.
    "free_local_uid(root",
    // A folder's uids and missing headers for the index in one hold;
    // `cache::folder_headers_shared` reads a page per hold.
    "cache::folder_headers(conn,",
    // Every uid of a folder in one hold, for a sync; read a page per hold.
    "require_db(|conn| mailvault_core::custody::cache::uid_set(",
    "with_db(|conn| mailvault_core::custody::cache::uid_set(",
    // A sync's coverage read and walk end took the folder's uids in the hold
    // that checked its owner; `held_uids` pages them, the owner checked in each.
    "cache::uid_set(conn, &self.account, &self.mailbox)",
    // A folder's uids in one hold for an import's or upload's row reader, a
    // refresh's before/after compare, and a Graph walk's baseline;
    // `crate::custody::cached_uid_set` pages them.
    "with_conn(state, |c| cache::uid_set(c, account, mailbox))",
    "cache::uid_set(conn, &account_id, &mailbox)",
    // Whether a folder's cache is empty needs one row, not all of them.
    "cache::uid_set(conn, &id, &mailbox)",
];

fn offenders(dir: &Path, found: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).expect("read the source tree").flatten() {
        let path = entry.path();
        if path.is_dir() {
            offenders(&path, found);
            continue;
        }
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        // Test files, and the tail of a module from its `mod tests` on.
        if !name.ends_with(".rs") || name == "tests.rs" || name.ends_with("_tests.rs") {
            continue;
        }
        let source = std::fs::read_to_string(&path).expect("read a source file");
        let shipped = source.lines().take_while(|line| !line.starts_with("mod tests {"));
        for (number, line) in shipped.enumerate() {
            if WHOLE_FOLDER_READS.iter().any(|read| line.contains(read)) {
                found.push(format!("{}:{}: {}", path.display(), number + 1, line.trim()));
            }
        }
    }
}

#[test]
fn no_daemon_path_reads_a_whole_folder_in_one_hold() {
    let mut found = Vec::new();
    offenders(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut found);
    assert!(
        found.is_empty(),
        "read it with crate::custody::read_headers instead:\n{}",
        found.join("\n")
    );
}
