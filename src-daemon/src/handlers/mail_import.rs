//! Routes of the Outlook and Thunderbird import (`mail_import_job`). They
//! share the `Mbox` domain's rows: `handlers::mbox::route` hands over every
//! method it does not answer itself.
//!
//! `mail_import_discover` lists where Outlook and Thunderbird keep their
//! stores; `mail_import_scan {sourcePath}` walks a source's folders with
//! their counts (no message bodies); `mail_import_start {sourcePath,
//! accountId, mode: "local"|"folders", fallbackMailbox?, sourceAccounts?}`
//! answers `{jobId}` at once and runs the import on its own thread;
//! `mail_import_status {accountId?}` and `mail_import_cancel {jobId}` follow
//! and stop it. Errors keep their `E_MAIL_IMPORT_*` code at the front, so
//! the app maps them to catalog keys.

use crate::handlers::common::{blocking, done, opt_str_arg, str_arg};
use crate::ipc::{self, RpcResponse};
use crate::job_support::is_job_id;
use crate::mail_import_job::{self, Mode, Request};
use crate::state::DaemonState;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

macro_rules! req {
    ($result:expr) => {
        match $result {
            Ok(v) => v,
            Err(resp) => return Some(resp),
        }
    };
}

fn invalid(id: Value, message: String) -> Option<RpcResponse> {
    Some(RpcResponse::error(id, ipc::INVALID_PARAMS, message))
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    Some(match method {
        "mail_import_discover" => done(id, blocking(|| Ok::<Value, String>(mail_import_job::discover())).await.and_then(|r| r)),
        "mail_import_scan" => {
            let source_path = req!(str_arg(&id, params, "sourcePath"));
            done(id, blocking(move || mail_import_job::scan(std::path::Path::new(&source_path))).await.and_then(|r| r))
        }
        "mail_import_start" => {
            let source_path = req!(str_arg(&id, params, "sourcePath"));
            let account_id = req!(str_arg(&id, params, "accountId"));
            if !mailvault_core::vault_files::is_plain_account_id(&account_id) {
                return invalid(id, format!("Invalid accountId: {account_id:?}"));
            }
            let Some(mode) = params.get("mode").and_then(Value::as_str).and_then(Mode::parse) else {
                return invalid(id, format!("Unknown mode {}", params["mode"]));
            };
            let source_accounts = match params.get("sourceAccounts") {
                None | Some(Value::Null) => None,
                Some(Value::Array(ids)) if ids.iter().all(Value::is_string) => Some(ids.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()),
                Some(other) => return invalid(id, format!("sourceAccounts must be a list of ids, not {other}")),
            };
            let request = Request {
                source_path: PathBuf::from(source_path),
                account_id,
                mode,
                fallback: opt_str_arg(params, "fallbackMailbox"),
                source_accounts,
                #[cfg(test)]
                panic_after: None,
            };
            let state = Arc::clone(state);
            done(id, blocking(move || mail_import_job::start(&state, request)).await.and_then(|r| r))
        }
        "mail_import_status" => {
            let account_id = opt_str_arg(params, "accountId");
            let state = Arc::clone(state);
            done(id, blocking(move || Ok::<Value, String>(mail_import_job::status(&state, account_id.as_deref()))).await.and_then(|r| r))
        }
        "mail_import_cancel" => {
            let job_id = req!(str_arg(&id, params, "jobId"));
            if !is_job_id(&job_id) {
                return invalid(id, "Invalid jobId".to_string());
            }
            let state = Arc::clone(state);
            done(id, blocking(move || mail_import_job::cancel(&state, &job_id)).await.and_then(|r| r))
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::handle_request_for_test;
    use serde_json::json;

    fn st() -> (tempfile::TempDir, tempfile::TempDir, Arc<DaemonState>) {
        let vault = tempfile::tempdir().unwrap();
        let app = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(vault.path().to_path_buf(), app.path().to_path_buf(), true);
        s.seed_accounts_for_test(&["acct1"]);
        (vault, app, s)
    }

    fn fixture(name: &str) -> String {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src-core/tests/fixtures/mail_import").join(name).to_string_lossy().into_owned()
    }

    #[tokio::test]
    async fn the_mail_import_routes_answer_through_the_dispatcher() {
        let (_v, _a, s) = st();
        let scan = handle_request_for_test(&s, "mail_import_scan", json!({"sourcePath": fixture("workshop.pst")})).await;
        let scan = scan.result.expect("a scan");
        assert_eq!(scan["kind"], json!("pst"));
        assert_eq!(scan["total"], json!(8));

        let discover = handle_request_for_test(&s, "mail_import_discover", json!({})).await.result.expect("candidates");
        assert!(discover["candidates"].is_array(), "{discover}");
        assert!(discover["thunderbirdRoots"].is_array() && discover["outlookDirs"].is_array(), "{discover}");

        let status = handle_request_for_test(&s, "mail_import_status", json!({"accountId": "acct1"})).await.result.expect("a status");
        assert_eq!(status, json!({"jobs": []}));

        let cancel = handle_request_for_test(&s, "mail_import_cancel", json!({"jobId": "nope-1"})).await;
        assert!(cancel.error.expect("no such job").message.starts_with("E_MAIL_IMPORT_NOT_FOUND"));
    }

    #[tokio::test]
    async fn mail_import_start_checks_its_params_and_passes_error_codes_through() {
        let (_v, _a, s) = st();
        let call = |p: Value| handle_request_for_test(&s, "mail_import_start", p);
        let bad_mode = call(json!({"sourcePath": fixture("workshop.pst"), "accountId": "acct1", "mode": "server"})).await;
        assert_eq!(bad_mode.error.expect("refused").code, ipc::INVALID_PARAMS);
        let no_path = call(json!({"accountId": "acct1", "mode": "local"})).await;
        assert_eq!(no_path.error.expect("refused").code, ipc::INVALID_PARAMS);
        let bad_account = call(json!({"sourcePath": fixture("workshop.pst"), "accountId": "../x", "mode": "local"})).await;
        assert_eq!(bad_account.error.expect("refused").code, ipc::INVALID_PARAMS);
        let bad_list = call(json!({"sourcePath": fixture("workshop.pst"), "accountId": "acct1", "mode": "local", "sourceAccounts": "all"})).await;
        assert_eq!(bad_list.error.expect("refused").code, ipc::INVALID_PARAMS);
        let missing = call(json!({"sourcePath": "/nonexistent-dir-xyz/Outlook.pst", "accountId": "acct1", "mode": "folders"})).await;
        let msg = missing.error.expect("refused").message;
        assert!(msg.starts_with("E_MAIL_IMPORT_UNREADABLE"), "{msg}");
        let scan = handle_request_for_test(&s, "mail_import_scan", json!({"sourcePath": "/nonexistent-dir-xyz/Outlook.pst"})).await;
        assert!(scan.error.expect("refused").message.starts_with("E_MAIL_IMPORT_UNREADABLE"));
    }
}
