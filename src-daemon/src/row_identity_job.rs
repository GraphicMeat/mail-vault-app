//! Converges stored rows to the row identity contract
//! (`mailvault_core::row_identity`): `header_cache` and `vault_entries` in
//! custody, then the search index's `messages`, each stored row gains
//! `accountId`, `mailbox`, `uid` and `messageId` (the index: no `mailbox`,
//! its vault dir is named at read time).
//!
//! One `row-identity` OS thread at background QoS, started after the socket
//! answers. It works in units (`migrate::unit`: one `UPDATE` over at most 200
//! rows in its own short `BEGIN IMMEDIATE` transaction, the cursor written in
//! the same transaction), takes the store's lock for that one unit only,
//! waits for a quiet UI before each unit (`search_index::yield_to_foreground`)
//! and sleeps a little between units. A restart resumes at the last committed
//! cursor; a table walked to its end is marked done and never walked again.
//! No reader waits on it: rows are stamped at read time whatever is stored.
use crate::state::DaemonState;
use mailvault_core::row_identity::migrate::{self, Table};
use std::sync::Arc;
use std::time::Duration;
use tracing::{info, warn};

/// Between units: a write the sync has waiting gets the lock first.
const PAUSE: Duration = Duration::from_millis(20);
const RETRY: Duration = Duration::from_secs(30);
/// Failed units per table before the walk leaves it to the next start.
const MAX_FAILURES: u32 = 5;

/// Which store a table lives in.
fn run_unit(state: &DaemonState, table: Table) -> Result<Option<usize>, String> {
    match table {
        Table::HeaderCache | Table::VaultEntries => crate::custody::with_conn(state, |c| migrate::unit(c, table)),
        Table::IndexMessages => {
            let guard = mailvault_core::search_index::lock(&state.search_index.db);
            // A closed index (off, or not opened yet) is walked on a later start.
            let Some(conn) = guard.as_ref() else { return Ok(None) };
            migrate::unit(conn, table)
        }
    }
}

/// Walk every table to its end. `yield_fn` runs before each unit, `sleep_fn`
/// between units and after a failed one. Returns the rows rewritten per table.
pub(crate) fn run_until_done(state: &DaemonState, mut yield_fn: impl FnMut(), mut sleep_fn: impl FnMut(Duration)) -> Vec<(Table, usize)> {
    let mut totals = Vec::new();
    for table in [Table::HeaderCache, Table::VaultEntries, Table::IndexMessages] {
        let (mut rows, mut failures) = (0usize, 0u32);
        loop {
            yield_fn();
            match run_unit(state, table) {
                Ok(Some(n)) => {
                    rows += n;
                    sleep_fn(PAUSE);
                }
                Ok(None) => {
                    info!("[row-identity] {}: {rows} rows, done", table.name());
                    break;
                }
                Err(error) => {
                    failures += 1;
                    warn!("[row-identity] {}: unit failed ({failures}/{MAX_FAILURES}): {error}", table.name());
                    if failures >= MAX_FAILURES {
                        break;
                    }
                    sleep_fn(RETRY);
                }
            }
        }
        totals.push((table, rows));
    }
    totals
}

pub fn start(state: Arc<DaemonState>) {
    let _ = std::thread::Builder::new().name("row-identity".into()).spawn(move || {
        crate::job_support::background_qos();
        let search = Arc::clone(&state.search_index);
        run_until_done(&state, || crate::search_index::yield_to_foreground(&search), std::thread::sleep);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn seed(state: &DaemonState, n: u32) {
        crate::custody::with_conn(state, |c| {
            let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
            for uid in 1..=n {
                let json = format!("{{\"uid\":{uid},\"message_id\":\"<m{uid}@x>\"}}");
                tx.execute("INSERT INTO header_cache VALUES ('a','INBOX',?1,?1,0,?2)", rusqlite::params![uid, json]).map_err(|e| e.to_string())?;
                tx.execute("INSERT INTO vault_entries VALUES ('a','Archive',?1,?2)", rusqlite::params![uid, json]).map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())
        })
        .unwrap();
    }

    fn header(state: &DaemonState, uid: u32) -> Value {
        let text = crate::custody::with_conn(state, |c| {
            c.query_row("SELECT header_json FROM header_cache WHERE uid=?1", [uid], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())
        })
        .unwrap();
        serde_json::from_str(&text).unwrap()
    }

    #[test]
    fn seeded_rows_without_the_fields_all_have_them_after_a_run_and_it_yields_between_units() {
        let d = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(d.path().to_path_buf(), d.path().to_path_buf(), true);
        seed(&s, 450);
        let mut yields = 0;
        let totals = run_until_done(&s, || yields += 1, |_| {});
        assert_eq!(totals, vec![(Table::HeaderCache, 450), (Table::VaultEntries, 450), (Table::IndexMessages, 0)]);
        assert!(yields >= 6, "yielded to the UI before every unit, got {yields}");
        for uid in [1, 200, 201, 450] {
            let row = header(&s, uid);
            assert_eq!((row["accountId"].as_str(), row["mailbox"].as_str(), row["uid"].as_u64()), (Some("a"), Some("INBOX"), Some(u64::from(uid))));
            assert_eq!(row["messageId"], format!("<m{uid}@x>"));
        }
        // Done: a second start rewrites nothing.
        assert_eq!(run_until_done(&s, || {}, |_| {}), vec![(Table::HeaderCache, 0), (Table::VaultEntries, 0), (Table::IndexMessages, 0)]);
    }

    /// The custody lock is free between two units: a read issued from the
    /// yield (as a foreground RPC would be) gets it at once, and a write made
    /// there is kept by the next unit.
    #[test]
    fn the_store_is_free_between_units_and_a_write_between_them_survives() {
        let d = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(d.path().to_path_buf(), d.path().to_path_buf(), true);
        seed(&s, 400);
        let mut reads = 0;
        let mut wrote = false;
        run_until_done(
            &s,
            || {
                let t = std::time::Instant::now();
                let n: i64 = crate::custody::with_conn(&s, |c| c.query_row("SELECT count(*) FROM header_cache", [], |r| r.get(0)).map_err(|e| e.to_string())).unwrap();
                assert_eq!(n, 400);
                assert!(t.elapsed() < Duration::from_millis(500), "a read between units waited {:?}", t.elapsed());
                reads += 1;
                if !wrote {
                    wrote = true;
                    crate::custody::with_conn(&s, |c| c.execute("UPDATE header_cache SET header_json='{\"uid\":300,\"subject\":\"fresh\"}' WHERE uid=300", []).map(drop).map_err(|e| e.to_string())).unwrap();
                }
            },
            |_| {},
        );
        assert!(reads >= 2);
        let row = header(&s, 300);
        assert_eq!(row["subject"], "fresh");
        assert_eq!(row["accountId"], "a");
    }

    #[test]
    fn a_walk_cut_off_mid_way_resumes_at_its_cursor() {
        let d = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(d.path().to_path_buf(), d.path().to_path_buf(), true);
        seed(&s, 300);
        // One unit, then the daemon quits.
        assert_eq!(run_unit(&s, Table::HeaderCache).unwrap(), Some(200));
        assert!(header(&s, 250).get("accountId").is_none(), "not reached yet");
        let totals = run_until_done(&s, || {}, |_| {});
        assert_eq!(totals[0], (Table::HeaderCache, 100), "the second start does only what is left");
        assert_eq!(header(&s, 250)["accountId"], "a");
    }
}
