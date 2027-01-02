//! Daemon routes for account migration (Task 4.7), backed by `crate::migration`,
//! moved from `src-tauri/src/migration.rs`. **No cutover in this task**: the
//! Tauri commands in `commands.rs` are untouched and still serve the frontend;
//! this router exists but nothing calls it yet. Task 4.8 deletes them and
//! switches the frontend to `daemon_rpc`.
//!
//! Cancel/pause/notify tokens are `DaemonState.run_tokens` entries under kind
//! "migration" (decision 7, `common::RunGuard::register_with_pause`),
//! replacing the app's single-slot `MigrationCancelToken`/
//! `MigrationPauseToken`/`MigrationNotify`.

use crate::handlers::common::{self, cancel_kind, pause_kind, resume_kind, str_arg, RunGuard};
use crate::ipc::{self, RpcResponse};
use crate::migration::{self, FolderMapping, Side};
use crate::migration_copies;
use crate::state::DaemonState;
use mailvault_core::imap::ImapConfig;
use serde_json::Value;
use std::sync::Arc;

#[cfg(test)]
static MIGRATION_DONE_REGISTRY: crate::test_gates::Gates<std::path::PathBuf, std::sync::mpsc::Sender<()>> = crate::test_gates::Gates::new();
#[cfg(test)]
fn arm_migration_done(path: &std::path::Path) -> std::sync::mpsc::Receiver<()> {
    let (tx, rx) = std::sync::mpsc::channel();
    MIGRATION_DONE_REGISTRY.arm(path.to_path_buf(), tx);
    rx
}
#[cfg(test)]
fn migration_done(path: &std::path::Path) -> Option<crate::credentials::TestTaskDone> {
    MIGRATION_DONE_REGISTRY.take(path).map(crate::credentials::TestTaskDone)
}

macro_rules! req {
    ($result:expr) => {
        match $result {
            Ok(v) => v,
            Err(resp) => return Some(resp),
        }
    };
}

fn parse_folder_mappings(id: &Value, params: &Value) -> Result<Vec<FolderMapping>, RpcResponse> {
    params
        .get("folderMappings")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .ok_or_else(|| RpcResponse::error(id.clone(), ipc::INVALID_PARAMS, "Missing folderMappings"))
}

fn parse_imap_config(id: &Value, json_str: &str, which: &str) -> Result<ImapConfig, RpcResponse> {
    serde_json::from_str(json_str)
        .map_err(|e| RpcResponse::error(id.clone(), ipc::INVALID_PARAMS, format!("Bad {which} account JSON: {e}")))
}

/// Spawns `migration::run_migration` under a fresh "migration" `RunGuard`,
/// returning immediately (decision 8: this is a "kick off a job" call, not
/// the job itself -- progress flows over `channel.open`). Shared by
/// `start_migration` and `resume_migration`, which differ only in where
/// `folder_mappings` comes from.
#[allow(clippy::too_many_arguments)]
fn spawn_migration(
    state: &Arc<DaemonState>,
    source_config: ImapConfig,
    dest_config: ImapConfig,
    source_transport: String,
    dest_transport: String,
    source_account_json: String,
    dest_account_json: String,
    folder_mappings: Vec<FolderMapping>,
    vault_account: Option<String>,
) -> Result<(), String> {
    let owner = state.account_lifecycle.try_unscoped_operation().map_err(|_| "errors.keychainBusy".to_owned())?;
    let guard = RunGuard::register_with_pause(state, "migration");
    let cancel = guard.cancel();
    let pause = guard.pause();
    let notify = guard.notify();
    let state = Arc::clone(state);
    tokio::spawn(async move {
        #[cfg(test)]
        let _done = migration_done(&state.app_dir);
        let _owner = owner;
        // Keep the guard alive for the whole run so the token stays
        // registered (and reachable by cancel_migration/pause_migration)
        // until this task actually finishes -- it drops here on every exit
        // path: success, error, or (task cancellation aside) panic.
        let _guard = guard;
        let result = migration::run_migration(
            state,
            source_config,
            dest_config,
            source_transport,
            dest_transport,
            source_account_json,
            dest_account_json,
            folder_mappings,
            vault_account,
            cancel,
            pause,
            notify,
        )
        .await;
        if let Err(e) = result {
            tracing::error!("[migration] run_migration failed: {}", e);
        }
    });
    Ok(())
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    Some(match method {
        "start_migration" => {
            let source_account = req!(str_arg(&id, params, "sourceAccount"));
            let dest_account = req!(str_arg(&id, params, "destAccount"));
            let source_transport = req!(str_arg(&id, params, "sourceTransport"));
            let dest_transport = req!(str_arg(&id, params, "destTransport"));
            let folder_mappings = req!(parse_folder_mappings(&id, params));
            let vault_account = if params.get("includeLocalArchive").and_then(Value::as_bool).unwrap_or(false) {
                let source_id = serde_json::from_str::<Value>(&source_account).ok().and_then(|a| a["id"].as_str().map(str::to_owned));
                match source_id.filter(|a| mailvault_core::vault_files::is_plain_account_id(a)) {
                    Some(account_id) => Some(account_id),
                    None => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "sourceAccount names no vault account")),
                }
            } else {
                None
            };
            let source_config = req!(parse_imap_config(&id, &source_account, "source"));
            let dest_config = req!(parse_imap_config(&id, &dest_account, "dest"));

            // A new run's record starts empty, unless another run still writes it.
            if !common::is_running(state, "migration") {
                if let Err(error) = migration_copies::forget(&state.app_dir) {
                    return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, error));
                }
            }
            if let Err(error) = spawn_migration(
                state,
                source_config,
                dest_config,
                source_transport,
                dest_transport,
                source_account,
                dest_account,
                folder_mappings,
                vault_account,
            ) { return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, error)); }
            RpcResponse::success(id, Value::Null)
        }
        "cancel_migration" => RpcResponse::success(id, serde_json::json!({"cancelled": cancel_kind(state, "migration")})),
        "pause_migration" => RpcResponse::success(id, serde_json::json!({"paused": pause_kind(state, "migration")})),
        "resume_migration" => {
            let source_account = req!(str_arg(&id, params, "sourceAccount"));
            let dest_account = req!(str_arg(&id, params, "destAccount"));
            let source_transport = req!(str_arg(&id, params, "sourceTransport"));
            let dest_transport = req!(str_arg(&id, params, "destTransport"));
            let source_config = req!(parse_imap_config(&id, &source_account, "source"));
            let dest_config = req!(parse_imap_config(&id, &dest_account, "dest"));

            // A run still registered in this daemon is parked (or running):
            // wake that one instead of spawning a second beside it. Only a
            // daemon restart, or a run that already ended, rebuilds from disk.
            if resume_kind(state, "migration") > 0 {
                return Some(RpcResponse::success(id, Value::Null));
            }

            let app_dir = state.app_dir.clone();
            let loaded = match common::blocking(move || migration::load_migration_state(&app_dir)).await.and_then(|r| r) {
                Ok(Some(s)) => s,
                Ok(None) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "No migration state found to resume")),
                Err(e) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e)),
            };

            let vault_account = loaded.vault_account;
            let remaining: Vec<FolderMapping> = loaded.folder_mappings.into_iter().filter(|f| f.status != "completed").collect();

            if let Err(error) = spawn_migration(
                state,
                source_config,
                dest_config,
                source_transport,
                dest_transport,
                source_account,
                dest_account,
                remaining,
                vault_account,
            ) { return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, error)); }
            RpcResponse::success(id, Value::Null)
        }
        // Stops the run and moves the copies it made to the destination's
        // Trash: `{removed, left}`. The checkpoint goes only when nothing is left.
        "remove_migrated_emails" => {
            let dest_account = req!(str_arg(&id, params, "destAccount"));
            let dest_transport = req!(str_arg(&id, params, "destTransport"));
            let dest = Side::new(req!(parse_imap_config(&id, &dest_account, "dest")), &dest_transport);
            let Ok(_owner) = state.account_lifecycle.try_unscoped_operation() else {
                return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy"));
            };
            // Read before the cancel, which ends the run's checkpoint.
            let expected = match migration::load_migration_state(&state.app_dir) {
                Ok(Some(run)) if run.dest_email.eq_ignore_ascii_case(&dest.email) => run.migrated_emails,
                _ => 0,
            };
            cancel_kind(state, "migration");
            // The message in hand lands first, and is recorded.
            while common::is_running(state, "migration") {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            let cleared = match migration_copies::remove(state, &dest, expected).await {
                Ok(done) if done.left == 0 => migration::clear_migration_state(&state.app_dir).map(|()| done),
                done => done,
            };
            match cleared {
                Ok(done) => RpcResponse::success(id, serde_json::to_value(done).unwrap_or_default()),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }
        "get_migration_state" => {
            let app_dir = state.app_dir.clone();
            let live = common::is_running(state, "migration");
            let result = common::blocking(move || migration::load_migration_state(&app_dir)).await.and_then(|r| r).map(|saved| {
                // "running" with no run behind it was cut off by a quit or a crash: it waits for a resume like a paused one.
                saved.map(|mut run| {
                    if !live && run.status == "running" {
                        run.status = "paused".to_string();
                    }
                    run
                })
            });
            match result {
                Ok(v) => RpcResponse::success(id, serde_json::to_value(v).unwrap_or(Value::Null)),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }
        "clear_migration_state_cmd" => {
            let app_dir = state.app_dir.clone();
            let result = common::blocking(move || migration::clear_migration_state(&app_dir).and_then(|()| migration_copies::forget(&app_dir))).await.and_then(|r| r);
            match result {
                Ok(()) => RpcResponse::success(id, serde_json::json!({"cleared": true})),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }
        "count_migration_folders" => {
            let source_account = req!(str_arg(&id, params, "sourceAccount"));
            let source_transport = req!(str_arg(&id, params, "sourceTransport"));
            let folder_mappings = req!(parse_folder_mappings(&id, params));
            let source_config = req!(parse_imap_config(&id, &source_account, "source"));
            let state = Arc::clone(state);
            tokio::spawn(async move {
                if let Err(e) = migration::count_migration_folders(state, source_config, source_transport, folder_mappings).await {
                    tracing::error!("[migration] count_migration_folders failed: {}", e);
                }
            });
            RpcResponse::success(id, Value::Null)
        }
        "get_folder_mappings" => {
            let source_account = req!(str_arg(&id, params, "sourceAccount"));
            let dest_account = req!(str_arg(&id, params, "destAccount"));
            let source_transport = req!(str_arg(&id, params, "sourceTransport"));
            let dest_transport = req!(str_arg(&id, params, "destTransport"));
            let source_config = req!(parse_imap_config(&id, &source_account, "source"));
            let dest_config = req!(parse_imap_config(&id, &dest_account, "dest"));
            let result = migration::get_folder_mappings(state, &source_config, &dest_config, &source_transport, &dest_transport).await;
            match result {
                Ok(v) => RpcResponse::success(id, serde_json::to_value(v).unwrap_or_default()),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::handle_request_for_test;
    use mock_imap::state::{synthetic_mailbox, Mailbox};
    use mock_imap::{Action, MockImap, Scenario, Trigger};
    use serde_json::json;
    use std::time::Duration;

    fn st(mail_dir_ok: bool) -> (tempfile::TempDir, tempfile::TempDir, Arc<DaemonState>) {
        let vault = tempfile::tempdir().unwrap();
        let app_dir = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(vault.path().to_path_buf(), app_dir.path().to_path_buf(), mail_dir_ok);
        std::fs::write(app_dir.path().join("accounts.json"), r#"[{"id":"a"},{"id":"b"}]"#).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        (vault, app_dir, s)
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> RpcResponse {
        route(s, method, &params, json!(1)).await.expect("routed")
    }

    /// Build an `ImapConfig` JSON string pointed at a running mock server,
    /// with plaintext enabled (the client only honors this for loopback).
    fn account_json(server: &MockImap, email: &str) -> String {
        std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
        json!({
            "email": email,
            "password": "hunter2",
            "imapHost": server.host(),
            "imapPort": server.port(),
            "imapSecure": true,
        })
        .to_string()
    }

    fn mailbox_with(name: &str, uids: &[u32]) -> Mailbox {
        let mut mb = Mailbox::new(name);
        for &uid in uids {
            mb.add(mock_imap::Message::new(
                uid,
                format!(
                    "From: sender@example.com\r\nTo: user@example.com\r\nSubject: msg {uid}\r\nDate: Thu, 01 Jan 2026 12:00:00 +0000\r\nMessage-ID: <{uid}@example.com>\r\n\r\nbody {uid}\r\n"
                ),
            ));
        }
        mb
    }

    fn inbox_with(uids: &[u32]) -> Mailbox {
        mailbox_with("INBOX", uids)
    }

    async fn wait_for<F: Fn() -> bool>(pred: F, timeout: Duration) -> bool {
        let start = std::time::Instant::now();
        while start.elapsed() < timeout {
            if pred() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        pred()
    }

    // ── Routing / params ─────────────────────────────────────────────────

    #[tokio::test]
    async fn another_domains_method_is_not_routed_here() {
        let (_v, _a, s) = st(true);
        assert!(route(&s, "search_index_status", &json!({}), json!(1)).await.is_none());
    }

    #[tokio::test]
    async fn start_migration_reaches_this_router_through_handle_request() {
        let (_v, _a, s) = st(true);
        let resp = handle_request_for_test(&s, "start_migration", json!({})).await;
        let err = resp.error.expect("must be an error");
        assert_ne!(err.code, ipc::METHOD_NOT_FOUND, "start_migration did not reach handlers::migration::route");
    }

    #[tokio::test]
    async fn start_migration_missing_source_account_is_invalid_params() {
        let (_v, _a, s) = st(true);
        let resp = call(&s, "start_migration", json!({})).await;
        assert_eq!(resp.error.unwrap().code, ipc::INVALID_PARAMS);
    }

    // ── A real two-account run over the mock IMAP server ───────────────────

    #[tokio::test(flavor = "multi_thread")]
    async fn p4_migration_unscoped_owner_lasts_through_append() {
        struct Drain { gate: Option<mock_imap::CommandPause>, done: Option<std::sync::mpsc::Receiver<()>> }
        impl Drain {
            fn finish(&mut self) {
                self.gate.take().unwrap().release();
                if self.done.as_ref().unwrap().recv_timeout(Duration::from_secs(5)).is_err() { std::process::abort(); }
                self.done.take();
            }
        }
        impl Drop for Drain {
            fn drop(&mut self) {
                if let Some(mut gate) = self.gate.take() { gate.release(); }
                if let Some(done) = self.done.take() {
                    if done.recv_timeout(Duration::from_secs(5)).is_err() { std::process::abort(); }
                }
            }
        }
        let (_v, _a, s) = st(true);
        let source = MockImap::start(Scenario::new().mailbox(inbox_with(&[1])));
        let dest = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 0)));
        let gate = dest.pause_command("APPEND");
        let done = arm_migration_done(&s.app_dir);
        let mappings = vec![FolderMapping {
            source_path: "INBOX".into(), dest_path: "INBOX".into(), source_special_use: None,
            dest_folder_id: None, email_count: 1, status: "pending".into(), migrated: 0,
            skipped: 0, failed: 0, failed_uids: Vec::new(),
        }];
        let resp = call(&s, "start_migration", json!({
            "sourceAccount": account_json(&source, "source@example.com"),
            "destAccount": account_json(&dest, "dest@example.com"),
            "sourceTransport": "imap", "destTransport": "imap", "folderMappings": mappings,
        })).await;
        assert!(resp.error.is_none(), "migration admission: {:?}", resp.error);
        let mut drain = Drain { gate: Some(gate), done: Some(done) };
        let append_entered = drain.gate.as_ref().unwrap().entered(Duration::from_secs(5));
        let before = dest.state().mailboxes.iter().find(|mailbox| mailbox.name == "INBOX").unwrap().messages.len();
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["a".to_owned()].into(), ..Default::default() });
        let close = s.account_lifecycle.try_close(lease, "a");
        let busy = matches!(&close, Err(crate::account_lifecycle::LifecycleError::Busy));
        if let Ok(mut claim) = close {
            let drained = claim.wait_local_until(tokio::time::Instant::now() + Duration::from_secs(5)).await.unwrap();
            claim.mark_effects_started(drained).unwrap();
            claim.finish_retired().unwrap();
        }
        drain.gate.as_mut().unwrap().release();
        let completed = wait_for(|| migration::load_migration_state(&s.app_dir).ok().flatten().is_some_and(|state| state.status == "completed"), Duration::from_secs(15)).await;
        drain.finish();
        let task_done = true;
        let uploaded = dest.state().mailboxes.iter().find(|mailbox| mailbox.name == "INBOX").unwrap().messages.len();
        assert!(append_entered && before == 0 && completed && uploaded == 1 && task_done,
            "actual migration APPEND observation failed: entered={append_entered} before={before} completed={completed} uploaded={uploaded} done={task_done}");
        assert!(busy, "migration APPEND landed after A retired");
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["b".to_owned()].into(), ..Default::default() });
        assert!(s.account_lifecycle.try_close(lease, "b").is_ok(), "finite unscoped owner must release");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_two_account_migration_copies_messages_and_emits_progress() {
        let (_v, _a, s) = st(true);
        let source = MockImap::start(Scenario::new().mailbox(inbox_with(&[1, 2])));
        let dest = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 0)));

        let mut rx = s.events.subscribe();

        let mappings = vec![FolderMapping {
            source_path: "INBOX".to_string(),
            dest_path: "INBOX".to_string(),
            source_special_use: None,
            dest_folder_id: None,
            email_count: 2,
            status: "pending".to_string(),
            migrated: 0,
            skipped: 0,
            failed: 0,
            failed_uids: Vec::new(),
        }];

        let resp = call(
            &s,
            "start_migration",
            json!({
                "sourceAccount": account_json(&source, "source@example.com"),
                "destAccount": account_json(&dest, "dest@example.com"),
                "sourceTransport": "imap",
                "destTransport": "imap",
                "folderMappings": mappings,
            }),
        )
        .await;
        assert!(resp.error.is_none(), "start_migration must succeed: {:?}", resp.error);

        // A migration-progress frame must reach the bus.
        let saw_progress = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let line = rx.recv().await.expect("bus closed");
                if line.contains("migration-progress") {
                    return true;
                }
            }
        })
        .await
        .unwrap_or(false);
        assert!(saw_progress, "migration-progress never reached the bus");

        // The dest account's ImapPool copy actually has 2 messages once the
        // run completes: poll dest via a fresh session rather than sleeping
        // a fixed duration.
        let got = wait_for(
            || {
                // A crude but sufficient completion probe: the run's own
                // migration_state.json is written on every checkpoint/final
                // state and its status flips to "completed".
                match migration::load_migration_state(&s.app_dir) {
                    Ok(Some(st)) => st.status == "completed",
                    _ => false,
                }
            },
            Duration::from_secs(15),
        )
        .await;
        assert!(got, "migration never reached a completed state in time");

        let final_state = migration::load_migration_state(&s.app_dir).unwrap().expect("state saved");
        assert_eq!(final_state.migrated_emails, 2, "both messages migrated");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn cancel_migration_mid_run_stops_it() {
        let (_v, _a, s) = st(true);
        // A 300ms delay on every FETCH gives cancel_migration a reliable
        // window to land mid-run instead of racing a fast local mock server
        // to completion before the cancel RPC even arrives.
        let source = MockImap::start(
            Scenario::new()
                .mailbox(inbox_with(&(1..=20).collect::<Vec<_>>()))
                .fault(Trigger::on("FETCH"), Action::Delay(Duration::from_millis(300))),
        );
        let dest = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 0)));

        let mappings = vec![FolderMapping {
            source_path: "INBOX".to_string(),
            dest_path: "INBOX".to_string(),
            source_special_use: None,
            dest_folder_id: None,
            email_count: 20,
            status: "pending".to_string(),
            migrated: 0,
            skipped: 0,
            failed: 0,
            failed_uids: Vec::new(),
        }];

        call(
            &s,
            "start_migration",
            json!({
                "sourceAccount": account_json(&source, "source2@example.com"),
                "destAccount": account_json(&dest, "dest2@example.com"),
                "sourceTransport": "imap",
                "destTransport": "imap",
                "folderMappings": mappings,
            }),
        )
        .await;

        // Cancel almost immediately -- the run must stop, not run all 20 to completion.
        let cancel_resp = call(&s, "cancel_migration", json!({})).await;
        assert_eq!(cancel_resp.result.unwrap()["cancelled"], json!(1));

        let stopped = wait_for(
            || match migration::load_migration_state(&s.app_dir) {
                Ok(None) => true, // cancelled runs clear persistent state
                Ok(Some(st)) => st.status == "cancelled",
                Err(_) => false,
            },
            Duration::from_secs(15),
        )
        .await;
        assert!(stopped, "cancelled migration never stopped");
    }

    // ── Pause/resume round-trips through migration_state.json ──────────────

    #[tokio::test(flavor = "multi_thread")]
    async fn pause_migration_persists_a_paused_checkpoint() {
        let (_v, _a, s) = st(true);
        // Two folders, so folder 0 finishing (slowly, via the FETCH delay)
        // hands control to folder 1's top-of-loop pause check. The mid-folder
        // case has its own test. Folder 1's own path is never touched by
        // IMAP: the pause check fires before any I/O for it.
        let source = MockImap::start(
            Scenario::new()
                .mailbox(inbox_with(&[1, 2]))
                .fault(Trigger::on("FETCH"), Action::Delay(Duration::from_millis(300))),
        );
        let dest = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 0)));
        let mappings = vec![
            FolderMapping {
                source_path: "INBOX".to_string(), dest_path: "INBOX".to_string(), source_special_use: None,
                dest_folder_id: None, email_count: 2, status: "pending".to_string(), migrated: 0, skipped: 0, failed: 0, failed_uids: Vec::new(),
            },
            FolderMapping {
                source_path: "Archive".to_string(), dest_path: "Archive".to_string(), source_special_use: None,
                dest_folder_id: None, email_count: 0, status: "pending".to_string(), migrated: 0, skipped: 0, failed: 0, failed_uids: Vec::new(),
            },
        ];

        call(&s, "start_migration", json!({
            "sourceAccount": account_json(&source, "pause-src@example.com"),
            "destAccount": account_json(&dest, "pause-dst@example.com"),
            "sourceTransport": "imap",
            "destTransport": "imap",
            "folderMappings": mappings,
        })).await;

        let pause_resp = call(&s, "pause_migration", json!({})).await;
        assert_eq!(pause_resp.result.unwrap()["paused"], json!(1));

        let paused = wait_for(
            || matches!(migration::load_migration_state(&s.app_dir), Ok(Some(st)) if st.status == "paused"),
            Duration::from_secs(15),
        )
        .await;
        assert!(paused, "pause_migration never produced a paused checkpoint");
    }

    fn two_pending_folders(inbox_count: u32) -> Vec<FolderMapping> {
        ["INBOX", "Archive"]
            .iter()
            .map(|name| FolderMapping {
                source_path: name.to_string(), dest_path: name.to_string(), source_special_use: None,
                dest_folder_id: None, email_count: if *name == "INBOX" { inbox_count } else { 0 },
                status: "pending".to_string(), migrated: 0, skipped: 0, failed: 0, failed_uids: Vec::new(),
            })
            .collect()
    }

    fn live_migration_runs(s: &Arc<DaemonState>) -> usize {
        s.run_tokens.lock().unwrap().get("migration").map_or(0, Vec::len)
    }

    /// Pause then resume must continue the run that is parked, not start a
    /// second one beside it: one registered token, the same migration id, and
    /// the parked run itself carries on to "completed".
    #[tokio::test(flavor = "multi_thread")]
    async fn resume_after_pause_wakes_the_parked_run_instead_of_spawning_a_second() {
        let (_v, _a, s) = st(true);
        let source = MockImap::start(
            Scenario::new()
                .mailbox(inbox_with(&[1, 2]))
                .mailbox(mailbox_with("Archive", &[]))
                .fault(Trigger::on("FETCH"), Action::Delay(Duration::from_millis(300))),
        );
        let dest = MockImap::start(
            Scenario::new().mailbox(synthetic_mailbox("INBOX", 0)).mailbox(synthetic_mailbox("Archive", 0)),
        );
        let src = account_json(&source, "wake-src@example.com");
        let dst = account_json(&dest, "wake-dst@example.com");

        call(&s, "start_migration", json!({
            "sourceAccount": src, "destAccount": dst,
            "sourceTransport": "imap", "destTransport": "imap",
            "folderMappings": two_pending_folders(2),
        })).await;
        call(&s, "pause_migration", json!({})).await;
        assert!(
            wait_for(
                || matches!(migration::load_migration_state(&s.app_dir), Ok(Some(st)) if st.status == "paused"),
                Duration::from_secs(15),
            )
            .await,
            "never paused"
        );
        let paused_id = migration::load_migration_state(&s.app_dir).unwrap().unwrap().id;
        assert_eq!(live_migration_runs(&s), 1);

        let resp = call(&s, "resume_migration", json!({
            "sourceAccount": src, "destAccount": dst,
            "sourceTransport": "imap", "destTransport": "imap",
        })).await;
        assert!(resp.error.is_none(), "resume_migration must succeed: {:?}", resp.error);
        assert_eq!(live_migration_runs(&s), 1, "resume must not register a second run");

        assert!(
            wait_for(
                || matches!(migration::load_migration_state(&s.app_dir), Ok(Some(st)) if st.status == "completed"),
                Duration::from_secs(15),
            )
            .await,
            "resumed migration never completed"
        );
        let done = migration::load_migration_state(&s.app_dir).unwrap().unwrap();
        assert_eq!(done.id, paused_id, "the parked run must finish, not a fresh one");
        assert_eq!(done.migrated_emails, 2);
    }

    /// A pause that lands inside a folder's per-message loop must still write
    /// the "paused" checkpoint (it used to leave the file untouched until a
    /// folder boundary that a parked run never reaches).
    #[tokio::test(flavor = "multi_thread")]
    async fn a_mid_folder_pause_persists_a_paused_checkpoint() {
        let (_v, _a, s) = st(true);
        let source = MockImap::start(
            Scenario::new()
                .mailbox(inbox_with(&[1, 2, 3, 4, 5]))
                .fault(Trigger::on("FETCH"), Action::Delay(Duration::from_millis(300))),
        );
        let dest = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 0)));
        let mut events = s.events.subscribe();

        call(&s, "start_migration", json!({
            "sourceAccount": account_json(&source, "mid-src@example.com"),
            "destAccount": account_json(&dest, "mid-dst@example.com"),
            "sourceTransport": "imap", "destTransport": "imap",
            "folderMappings": vec![two_pending_folders(5).remove(0)],
        })).await;

        // Wait until the first message is through, so the pause is provably
        // inside the per-message loop and not at the top-of-folder check.
        let inside = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let Ok(line) = events.recv().await else { return false };
                let v: Value = serde_json::from_str(&line).unwrap_or_default();
                let p = &v["params"]["payload"];
                if v["params"]["name"] == "migration-progress" && p["status"] == "running" && p["migrated_emails"].as_u64() >= Some(1) {
                    return true;
                }
            }
        })
        .await
        .unwrap_or(false);
        assert!(inside, "run never got into the folder");

        call(&s, "pause_migration", json!({})).await;
        assert!(
            wait_for(
                || matches!(migration::load_migration_state(&s.app_dir), Ok(Some(st)) if st.status == "paused"),
                Duration::from_secs(15),
            )
            .await,
            "mid-folder pause never persisted a paused checkpoint"
        );
        let st = migration::load_migration_state(&s.app_dir).unwrap().unwrap();
        assert!(st.migrated_emails >= 1 && st.migrated_emails < 5, "checkpoint must reflect partial progress, got {}", st.migrated_emails);
    }

    /// The real `resume_migration` route: a pre-seeded `migration_state.json`
    /// with one folder already "completed" and one "pending" must relaunch
    /// only the pending one -- the completed folder's counters are untouched
    /// because it is filtered out before `run_migration` ever spawns.
    #[tokio::test(flavor = "multi_thread")]
    async fn resume_migration_relaunches_only_the_incomplete_folder() {
        let (_v, a, s) = st(true);
        let source = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 0))
                .mailbox(mailbox_with("Archive", &[1])),
        );
        let dest = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 0))
                .mailbox(synthetic_mailbox("Archive", 0)),
        );

        let seed = migration::MigrationState {
            id: "mig-resume".to_string(),
            source_email: "resume-src@example.com".to_string(),
            dest_email: "resume-dst@example.com".to_string(),
            source_transport: "imap".to_string(),
            dest_transport: "imap".to_string(),
            source_account_json: account_json(&source, "resume-src@example.com"),
            dest_account_json: account_json(&dest, "resume-dst@example.com"),
            status: "paused".to_string(),
            folder_mappings: vec![
                FolderMapping {
                    source_path: "INBOX".to_string(), dest_path: "INBOX".to_string(), source_special_use: None,
                    dest_folder_id: None, email_count: 1, status: "completed".to_string(), migrated: 1, skipped: 0, failed: 0, failed_uids: Vec::new(),
                },
                FolderMapping {
                    source_path: "Archive".to_string(), dest_path: "Archive".to_string(), source_special_use: None,
                    dest_folder_id: None, email_count: 1, status: "pending".to_string(), migrated: 0, skipped: 0, failed: 0, failed_uids: Vec::new(),
                },
            ],
            total_emails: 2,
            migrated_emails: 1,
            skipped_emails: 0,
            failed_emails: 0,
            started_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            vault_account: None,
        };
        migration::save_migration_state(a.path(), &seed).unwrap();

        let resp = call(&s, "resume_migration", json!({
            "sourceAccount": account_json(&source, "resume-src@example.com"),
            "destAccount": account_json(&dest, "resume-dst@example.com"),
            "sourceTransport": "imap",
            "destTransport": "imap",
        })).await;
        assert!(resp.error.is_none(), "resume_migration must succeed: {:?}", resp.error);

        let done = wait_for(
            || matches!(migration::load_migration_state(&s.app_dir), Ok(Some(st)) if st.status == "completed"),
            Duration::from_secs(15),
        )
        .await;
        assert!(done, "resumed migration never completed");

        let final_state = migration::load_migration_state(&s.app_dir).unwrap().expect("state saved");
        // Only the Archive folder's message was migrated by this run; the
        // already-completed INBOX folder's own counters (migrated: 1) came
        // from the seeded state, never re-run.
        assert_eq!(final_state.migrated_emails, 1, "only the resumed folder's message counts");
        let archive = final_state.folder_mappings.iter().find(|f| f.source_path == "Archive").unwrap();
        assert_eq!(archive.status, "completed");
        assert_eq!(archive.migrated, 1);
    }

    #[tokio::test]
    async fn get_migration_state_reads_what_save_migration_state_wrote() {
        let (_v, _a, s) = st(true);
        assert!(call(&s, "get_migration_state", json!({})).await.result.unwrap().is_null());

        let ms = migration::MigrationState {
            id: "x".to_string(), source_email: "a@x.com".to_string(), dest_email: "b@x.com".to_string(),
            source_transport: "imap".to_string(), dest_transport: "imap".to_string(),
            source_account_json: "{}".to_string(), dest_account_json: "{}".to_string(),
            status: "completed".to_string(), folder_mappings: Vec::new(), total_emails: 0,
            migrated_emails: 0, skipped_emails: 0, failed_emails: 0,
            started_at: "t".to_string(), updated_at: "t".to_string(),
            vault_account: None,
        };
        migration::save_migration_state(&s.app_dir, &ms).unwrap();

        let resp = call(&s, "get_migration_state", json!({})).await;
        assert_eq!(resp.result.unwrap()["status"], json!("completed"));

        // Cut off by a quit: offered for a resume, unless a run is really going.
        migration::save_migration_state(&s.app_dir, &migration::MigrationState { status: "running".to_string(), ..ms }).unwrap();
        assert_eq!(call(&s, "get_migration_state", json!({})).await.result.unwrap()["status"], json!("paused"));
        {
            let _run = RunGuard::register_with_pause(&s, "migration");
            assert_eq!(call(&s, "get_migration_state", json!({})).await.result.unwrap()["status"], json!("running"));
        }

        let cleared = call(&s, "clear_migration_state_cmd", json!({})).await;
        assert_eq!(cleared.result.unwrap()["cleared"], json!(true));
        assert!(call(&s, "get_migration_state", json!({})).await.result.unwrap().is_null());
    }

    // ── get_folder_mappings against the mock IMAP server ────────────────────

    #[tokio::test(flavor = "multi_thread")]
    async fn get_folder_mappings_maps_matching_special_use_and_mirrors_custom_folders() {
        let (_v, _a, s) = st(true);
        let source = MockImap::start(
            Scenario::new()
                .mailbox(synthetic_mailbox("INBOX", 0))
                .mailbox(synthetic_mailbox("Projects", 0)),
        );
        let dest = MockImap::start(Scenario::new().mailbox(synthetic_mailbox("INBOX", 0)));

        let resp = call(
            &s,
            "get_folder_mappings",
            json!({
                "sourceAccount": account_json(&source, "src3@example.com"),
                "destAccount": account_json(&dest, "dst3@example.com"),
                "sourceTransport": "imap",
                "destTransport": "imap",
            }),
        )
        .await;
        let mappings = resp.result.expect("get_folder_mappings must succeed");
        // `FolderMapping` has no serde rename: the wire key is `source_path`,
        // plain snake_case, matching every other Phase 4 payload (plan's
        // "no case normalization" decision).
        let paths: Vec<String> = mappings
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["source_path"].as_str().unwrap_or_default().to_string())
            .collect();
        assert!(paths.iter().any(|p| p == "INBOX"), "{paths:?}");
        assert!(paths.iter().any(|p| p == "Projects"), "{paths:?}");
    }

    // ── remove_migrated_emails ─────────────────────────────────────────────

    fn inbox_mapping() -> Value {
        json!([{
            "source_path": "INBOX", "dest_path": "INBOX", "source_special_use": null, "dest_folder_id": null,
            "email_count": 0, "status": "pending", "migrated": 0, "skipped": 0, "failed": 0,
        }])
    }

    async fn start(s: &Arc<DaemonState>, source: &str, dest: &str, include_vault: bool) {
        let started = call(s, "start_migration", json!({
            "sourceAccount": source, "destAccount": dest, "sourceTransport": "imap", "destTransport": "imap",
            "folderMappings": inbox_mapping(), "includeLocalArchive": include_vault,
        })).await;
        assert!(started.error.is_none(), "{:?}", started.error);
    }

    async fn migrate_all(s: &Arc<DaemonState>, source: &str, dest: &str, include_vault: bool) {
        start(s, source, dest, include_vault).await;
        assert!(wait_for(|| !common::is_running(s, "migration"), Duration::from_secs(20)).await, "the run never ended");
    }

    async fn remove(s: &Arc<DaemonState>, dest: &str) -> Value {
        let resp = call(s, "remove_migrated_emails", json!({"destAccount": dest, "destTransport": "imap"})).await;
        assert!(resp.error.is_none(), "{:?}", resp.error);
        resp.result.unwrap()
    }

    fn uids(server: &MockImap, mailbox: &str) -> Vec<u32> {
        server.state().find(mailbox).map(|mb| mb.messages.iter().map(|m| m.uid).collect()).unwrap_or_default()
    }

    fn dest_with(uids: &[u32]) -> Scenario {
        Scenario::new().mailbox(inbox_with(uids)).mailbox(Mailbox::new("Trash").with_attrs(&["\\Trash"]))
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn remove_moves_only_the_runs_own_copies_to_trash() {
        let (_v, a, s) = st(true);
        let source = MockImap::start(Scenario::new().mailbox(inbox_with(&[1, 2, 3])));
        // Message 1 is at both ends already; 9 is the destination's own.
        let dest = MockImap::start(dest_with(&[1, 9]));
        let (src, dst) = (account_json(&source, "s@example.com"), account_json(&dest, "d@example.com"));
        migrate_all(&s, &src, &dst, false).await;
        assert_eq!(uids(&dest, "INBOX").len(), 4);

        assert_eq!(remove(&s, &dst).await, json!({"removed": 2, "left": 0}));

        assert_eq!(uids(&dest, "INBOX"), [1, 9]);
        assert_eq!(uids(&dest, "Trash").len(), 2);
        assert_eq!(uids(&source, "INBOX"), [1, 2, 3], "the source keeps its mail");
        assert!(migration::load_migration_state(a.path()).unwrap().is_none());
        assert_eq!(remove(&s, &dst).await, json!({"removed": 0, "left": 0}), "the record is gone with the copies");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn remove_stops_a_running_migration_first() {
        let (_v, _a, s) = st(true);
        let source = MockImap::start(
            Scenario::new()
                .mailbox(inbox_with(&(1..=20).collect::<Vec<_>>()))
                .fault(Trigger::on("FETCH"), Action::Delay(Duration::from_millis(150))),
        );
        let dest = MockImap::start(dest_with(&[]));
        let (src, dst) = (account_json(&source, "s@example.com"), account_json(&dest, "d@example.com"));
        start(&s, &src, &dst, false).await;
        assert!(wait_for(|| uids(&dest, "INBOX").len() >= 2, Duration::from_secs(15)).await);

        let done = remove(&s, &dst).await;

        assert_eq!(done["left"], json!(0));
        assert!(uids(&dest, "INBOX").is_empty());
        let trashed = uids(&dest, "Trash").len();
        assert!(done["removed"] == json!(trashed) && trashed < 20, "{done} {trashed}");
        assert!(!common::is_running(&s, "migration"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn remove_touches_nothing_it_cannot_name() {
        // Rebuilt folder: the recorded uids name other messages now.
        let (_v, _a, s) = st(true);
        let source = MockImap::start(Scenario::new().mailbox(inbox_with(&[1, 2])));
        let src = account_json(&source, "s@example.com");
        let dest = MockImap::start(dest_with(&[]));
        let dst = account_json(&dest, "d@example.com");
        migrate_all(&s, &src, &dst, false).await;
        dest.mutate(|state| state.find_mut("INBOX").unwrap().uid_validity += 1);
        assert_eq!(remove(&s, &dst).await, json!({"removed": 0, "left": 2}));
        assert_eq!(uids(&dest, "INBOX").len(), 2);

        // Another account: the record is not its own.
        let other = MockImap::start(dest_with(&[1, 2]));
        assert_eq!(remove(&s, &account_json(&other, "other@example.com")).await, json!({"removed": 0, "left": 0}));
        assert_eq!(uids(&other, "INBOX"), [1, 2]);

        // A server that names no uid for an APPEND.
        let plain = MockImap::start(dest_with(&[]).without_cap("UIDPLUS"));
        let dst = account_json(&plain, "p@example.com");
        migrate_all(&s, &src, &dst, false).await;
        assert_eq!(remove(&s, &dst).await, json!({"removed": 0, "left": 2}));
        assert_eq!(uids(&plain, "INBOX").len(), 2);
    }

    /// Gmail files mail it already holds under the new label as the same
    /// message: that one was there before and stays.
    #[tokio::test(flavor = "multi_thread")]
    async fn remove_on_gmail_leaves_the_message_that_was_archived_there_before() {
        let (_v, _a, s) = st(true);
        let source = MockImap::start(Scenario::new().mailbox(inbox_with(&[1, 2])));
        let held = inbox_with(&[1]).messages[0].raw.clone();
        let dest = MockImap::start(
            Scenario::gmail().gmail_message(mock_imap::GmailMsg::new(held)).mailbox(Mailbox::new("[Gmail]/Trash").with_attrs(&["\\Trash"])),
        );
        let dst = account_json(&dest, "d@gmail.example");
        migrate_all(&s, &account_json(&source, "s@example.com"), &dst, false).await;
        assert_eq!((uids(&dest, "INBOX").len(), uids(&dest, "[Gmail]/All Mail").len()), (2, 2));

        assert_eq!(remove(&s, &dst).await, json!({"removed": 1, "left": 1}));

        assert_eq!(uids(&dest, "[Gmail]/All Mail"), [1], "the older message stays");
        assert_eq!(uids(&dest, "[Gmail]/Trash").len(), 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn remove_reports_copies_of_a_run_that_kept_no_record() {
        let (_v, a, s) = st(true);
        let source = MockImap::start(Scenario::new().mailbox(inbox_with(&[1, 2])));
        let dest = MockImap::start(dest_with(&[]));
        let dst = account_json(&dest, "d@example.com");
        migrate_all(&s, &account_json(&source, "s@example.com"), &dst, false).await;
        migration_copies::forget(a.path()).unwrap();
        assert_eq!(remove(&s, &dst).await, json!({"removed": 0, "left": 2}));
    }

    // ── includeLocalArchive ────────────────────────────────────────────────

    #[tokio::test(flavor = "multi_thread")]
    async fn vault_mail_the_server_lost_goes_along_when_asked() {
        let (v, _a, s) = st(true);
        let source = MockImap::start(Scenario::new().mailbox(inbox_with(&[1, 2])));
        // Kept: 1 (on the server too), 7 and 8 (gone there; 8 has no
        // Message-ID). Only downloaded: 9.
        let dir = mailvault_core::message_store::mailbox_dir(v.path(), "a", "INBOX").join("cur");
        std::fs::create_dir_all(&dir).unwrap();
        let file = |uid: u32| inbox_with(&[uid]).messages[0].raw.clone();
        std::fs::write(dir.join("1:2,AS.eml"), file(1)).unwrap();
        std::fs::write(dir.join("7:2,AS.eml"), file(7)).unwrap();
        std::fs::write(dir.join("8:2,A.eml"), "From: a@example.com\r\nSubject: no id\r\n\r\nx\r\n").unwrap();
        std::fs::write(dir.join("9:2,S.eml"), file(9)).unwrap();
        let mut src: Value = serde_json::from_str(&account_json(&source, "s@example.com")).unwrap();
        src["id"] = json!("a");
        let src = src.to_string();

        let without = MockImap::start(dest_with(&[]));
        migrate_all(&s, &src, &account_json(&without, "w@example.com"), false).await;
        assert_eq!(uids(&without, "INBOX").len(), 2);

        let dest = MockImap::start(dest_with(&[]));
        let dst = account_json(&dest, "d@example.com");
        migrate_all(&s, &src, &dst, true).await;
        let state = dest.state();
        let got = &state.find("INBOX").unwrap().messages;
        let subjects: Vec<bool> = ["msg 1", "msg 2", "msg 7", "no id"]
            .iter()
            .map(|subject| got.iter().any(|m| String::from_utf8_lossy(&m.raw).contains(&format!("Subject: {subject}\r\n"))))
            .collect();
        assert_eq!((got.len(), subjects), (4, vec![true; 4]));
        assert!(got.iter().any(|m| String::from_utf8_lossy(&m.raw).contains("msg 7") && m.flags.iter().any(|f| f == "\\Seen")));
        drop(state);
        let run = migration::load_migration_state(&s.app_dir).unwrap().unwrap();
        assert_eq!((run.migrated_emails, run.skipped_emails, run.failed_emails, run.total_emails), (4, 0, 0, 4));
        assert_eq!(run.vault_account.as_deref(), Some("a"), "a resume takes the vault along too");

        assert_eq!(remove(&s, &dst).await, json!({"removed": 4, "left": 0}));
        assert!(dir.join("7:2,AS.eml").exists(), "the vault keeps its files");
    }

    #[tokio::test]
    async fn vault_mail_needs_an_account_id_that_names_one() {
        let (_v, _a, s) = st(true);
        let account = |id: &str| json!({"id": id, "email": "s@example.com", "imapHost": "127.0.0.1"}).to_string();
        let resp = call(&s, "start_migration", json!({
            "sourceAccount": account("../b"), "destAccount": account("b"), "sourceTransport": "imap", "destTransport": "imap",
            "folderMappings": inbox_mapping(), "includeLocalArchive": true,
        })).await;
        assert_eq!(resp.error.unwrap().code, ipc::INVALID_PARAMS);
    }
}
