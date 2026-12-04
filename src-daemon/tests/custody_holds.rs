//! Source guard: no daemon path reads a whole folder's headers in one hold of
//! the custody lock.
//!
//! Every custody.db reader and writer shares one connection behind one mutex.
//! A user's log showed it held 76 seconds by a reader that took every cached
//! header of an account and parsed it inside the hold, so every request the
//! app made timed out. `crate::custody::read_headers` reads a page per hold
//! and parses outside it.

use std::path::Path;

const WHOLE_FOLDER_READS: [&str; 2] = ["cache::all_headers(", "cache::message_id_map("];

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
