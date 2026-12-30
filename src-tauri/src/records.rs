//! The records archive (`mailvault_core::records`), as a **bookmark forwarder** (see `backup.rs`):
//! the daemon does everything; the shell resolves the backup folder, names it as `mirrorRoot` and
//! holds its access while the call, or the job it started, uses it.

use serde_json::{json, Value};
use tauri::Manager;

use crate::backup::{forward, release_backup_path, resolve_backup_path};
use crate::external_location;
use crate::native_lease::{Job, Leases};

pub(crate) const RECORDS_PROGRESS: &str = "records-progress";
const START_BUDGET: std::time::Duration = std::time::Duration::from_secs(30);

/// The daemon calls that answer when they are done; anything else is refused.
const CALLS: [&str; 4] = ["backup.records.get", "backup.records.change", "backup.records.log", "backup.records.expired"];

/// Whether a `records-progress` frame is its job's last.
pub(crate) fn job_over(frame: &Value) -> bool {
    frame.get("finished").and_then(Value::as_bool) == Some(true)
}

fn blocking_error(e: tauri::Error) -> String {
    format!("Task join error: {e}")
}

#[tauri::command]
pub async fn records_call(app_handle: tauri::AppHandle, method: String, params: Value) -> Result<Value, String> {
    if !CALLS.contains(&method.as_str()) {
        return Err(format!("Not a records call: {method}"));
    }
    tauri::async_runtime::spawn_blocking(move || forward(&app_handle, &method, None, |_| params)).await.map_err(blocking_error)?
}

/// Start a job. `folder`: the folder the person picked for an export, whose file is
/// `params.work.dest`.
#[tauri::command]
pub async fn records_start(app_handle: tauri::AppHandle, params: Value, folder: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || start(&app_handle, params, folder)).await.map_err(blocking_error)?
}

fn start(app: &tauri::AppHandle, mut params: Value, folder: Option<String>) -> Result<Value, String> {
    let job_id = params.get("jobId").and_then(Value::as_str).ok_or("Missing jobId")?.to_string();
    let leases = app.try_state::<Leases>().ok_or("Folder access is not set up")?;
    let (root, owed) = resolve_backup_path(app, None);
    params.as_object_mut().ok_or("Bad request")?.insert("mirrorRoot".into(), json!(root));
    let call = || crate::daemon_call_blocking(app, "backup.records.start", params, START_BUDGET);
    // Two folders, two holds; the job's last frame ends both (`native_lease::KINDS`).
    let with_folder = || match folder {
        None => call(),
        Some(folder) => {
            let picked = crate::export_folder::open_picked(&folder)?;
            leases.call_holding(Job::RecordsExport, &job_id, &picked, &external_location::release_external_access, call, Result::is_ok)
        }
    };
    match root.as_deref().filter(|_| owed) {
        Some(path) => leases.call_holding(Job::Records, &job_id, path, &release_backup_path, with_folder, Result::is_ok),
        None => with_folder(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_frame_lets_go_of_both_folders_once() {
        let held = Leases::default();
        held.hold(Job::Records, "j", "/drive");
        held.hold(Job::RecordsExport, "j", "/picked");
        let paths = |frame: Value| held.after_event(RECORDS_PROGRESS, &frame).into_iter().map(|(_, p)| p).collect::<Vec<_>>();
        assert!(paths(json!({"jobId": "j", "done": 1, "total": 2})).is_empty());
        assert_eq!(paths(json!({"jobId": "j", "finished": true})), ["/drive", "/picked"]);
        assert!(paths(json!({"jobId": "j", "finished": true})).is_empty());
    }
}
