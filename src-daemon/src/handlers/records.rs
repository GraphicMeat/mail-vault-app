//! The records archive of an account (`mailvault_core::records`): its state, its settings, its log
//! and its long jobs (check, export, encrypting what is there, deleting expired mail). Every call
//! names the backup folder the shell resolved, like the other calls on that folder.
//!
//! A job answers `{ jobId }` at once and runs on a thread of its own at background QoS; its frames
//! are `records-progress`, the last one `finished`. Jobs that change files hold the account's
//! backup claim, so a backup and they never meet.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use mailvault_core::records::{self, check, drive, export, seal, stamp, today, Archive, Event, Wanted};
use serde::Deserialize;
use serde_json::{json, Value};

use super::common::{blocking, done};
use crate::ipc::RpcResponse;
use crate::job_support::{background_qos, lock, ProgressThrottle};
use crate::state::DaemonState;

pub(crate) const PROGRESS: &str = "records-progress";
const NO_FOLDER: &str = "errors.E_ABD_NO_BACKUP_DRIVE";
const MOST_YEARS: u32 = 100;
/// Between two checks nobody asked for, and between two timestamps.
const CHECK_EVERY_DAYS: i64 = 30;
const STAMP_EVERY_DAYS: i64 = 1;

/// An account's archive on the backup folder.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Of {
    account_id: String,
    email: String,
    mirror_root: Option<PathBuf>,
}

impl Of {
    fn read(params: &Value) -> Result<Of, String> {
        serde_json::from_value(params.clone()).map_err(|e| format!("Bad request: {e}"))
    }

    /// The root as the file system names it, as the backup itself does.
    fn root(&self) -> Result<PathBuf, String> {
        let root = self.mirror_root.as_ref().ok_or(NO_FOLDER)?;
        std::fs::canonicalize(root).ok().filter(|r| r.is_dir()).ok_or_else(|| NO_FOLDER.to_string())
    }

    fn find(&self) -> Result<Archive, String> {
        Archive::find(&drive::app_dir(), &self.root()?, &self.email)?.ok_or_else(|| records::E_FILES.to_string())
    }
}

// ── State ────────────────────────────────────────────────────────────────────

/// What the account's card shows. `available: false` when the backup folder is away.
fn view(of: &Of) -> Result<Value, String> {
    let job = lock(jobs()).iter().find(|(_, j)| j.email == of.email).map(|(id, j)| json!({"jobId": id, "kind": j.kind}));
    let Ok(root) = of.root() else { return Ok(json!({"available": false, "on": false, "job": job})) };
    let archive = match Archive::find(&drive::app_dir(), &root, &of.email) {
        Ok(Some(archive)) => archive,
        Ok(None) => return Ok(json!({"available": true, "on": false, "job": job})),
        Err(e) => return Ok(json!({"available": true, "on": true, "error": e, "job": job})),
    };
    let base = json!({
        "available": true, "on": true, "job": job, "password": archive.has_password(),
        "locked": !archive.ready(), "open": drive::open_key(&archive).is_some(), "report": archive.last_report(),
    });
    if !archive.ready() {
        return Ok(base);
    }
    drive::flush()?;
    let r = archive.records()?;
    let mut folders: Vec<&str> = r.kept.keys().map(|(f, _)| f.as_str()).collect::<HashSet<_>>().into_iter().collect();
    folders.sort();
    let mut view = base;
    let facts = json!({
        "keeping": r.keeping, "settled": r.settled, "years": r.years, "folderYears": r.folder_years, "hold": r.hold,
        "mails": r.kept.len(), "folders": folders, "expired": r.expired(today()).len(), "plainLeft": drive::plain_left(&archive)?,
        "stamping": r.stamping, "stampedAt": r.stamped.as_ref().map(|s| &s.1), "lines": r.last.as_ref().map_or(0, |l| l.0),
    });
    if let (Some(view), Some(facts)) = (view.as_object_mut(), facts.as_object()) {
        view.extend(facts.clone());
    }
    Ok(view)
}

/// One change to an archive. A recovery code or password comes here once and is kept nowhere.
#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", deny_unknown_fields)]
enum Change {
    Enable { code: String },
    Keep { on: bool },
    Period { folder: Option<String>, years: Option<u32> },
    Hold { on: bool, #[serde(default)] reason: String },
    Stamping { on: bool },
    Code { code: String, secret: Option<String> },
    Unlock { secret: String },
    Lock {},
    Password { password: String, code: String },
    ChangePassword { old: String, new: String },
}

fn change(of: &Of, change: Change) -> Result<(), String> {
    let changed = || -> Result<(), String> {
        if let Change::Enable { code } = &change {
            return Archive::create(&drive::app_dir(), &of.root()?, &of.email, code).map(|_| ());
        }
        let mut archive = of.find()?;
        match change {
            Change::Enable { .. } => Ok(()),
            // Switched on again: mail that came while it was off is looked for by the next job.
            Change::Keep { on } => archive.append(&[Event::Keeping { on }]),
            Change::Period { years: Some(years), .. } if years > MOST_YEARS => Err(records::E_YEARS.into()),
            Change::Period { folder, years } => archive.append(&[Event::Period { folder, years }]),
            Change::Hold { on, reason } => archive.append(&[Event::Hold { on, reason: reason.trim().to_string() }]),
            Change::Stamping { on } => archive.append(&[Event::Stamping { on }]),
            Change::Code { code, secret } => archive.new_code(&code, secret.as_deref()),
            Change::Unlock { secret } => {
                let key = archive.unlock(&secret)?;
                drive::keep_open(&archive, key);
                Ok(())
            }
            Change::Lock {} => {
                drive::lock_all();
                Ok(())
            }
            Change::Password { password, code } => {
                drive::flush()?;
                archive.set_password(&password, &code)?;
                drive::keep_open(&archive, archive.unlock(&password)?);
                Ok(())
            }
            Change::ChangePassword { old, new } => archive.change_password(&old, &new),
        }
    };
    let result = changed();
    drive::forget(&of.email);
    result
}

/// Whether a change needs the account's backup to stand still: the log is rewritten, or begins.
fn needs_quiet(params: &Value) -> bool {
    matches!(params["change"]["do"].as_str(), Some("enable" | "password"))
}

// ── Jobs ─────────────────────────────────────────────────────────────────────

struct Running {
    email: String,
    kind: &'static str,
    cancel: Arc<AtomicBool>,
}

fn jobs() -> &'static Mutex<HashMap<String, Running>> {
    static JOBS: OnceLock<Mutex<HashMap<String, Running>>> = OnceLock::new();
    JOBS.get_or_init(Default::default)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Work {
    /// Log what the log does not know, encrypt what is still readable.
    Settle {},
    Check { code: Option<String> },
    List { filter: export::Filter },
    Export { filter: export::Filter, lines: Vec<u64>, report: String, dest: PathBuf },
    Delete { lines: HashSet<u64> },
}

impl Work {
    fn name(&self) -> &'static str {
        match self {
            Work::Settle {} => "settle",
            Work::Check { .. } => "check",
            Work::List { .. } => "list",
            Work::Export { .. } => "export",
            Work::Delete { .. } => "delete",
        }
    }

    fn run(self, of: &Of, step: impl FnMut(usize, usize) -> bool) -> Result<Value, String> {
        let archive = of.find()?;
        let key = drive::open_key(&archive);
        drive::flush()?;
        match self {
            Work::Settle {} => drive::settle(&of.root()?, &of.email, step).map(|mails| json!({ "mails": mails })),
            Work::Check { code } => check::run(&archive, code.as_deref().filter(|c| !c.trim().is_empty()), step).and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
            Work::List { filter } => export::list(&archive, key.as_ref(), &filter, step).map(|rows| json!({ "rows": rows })),
            Work::Export { filter, lines, report, dest } => export::write(&archive, key.as_ref(), &lines, &filter, &report, &dest, step).map(|mails| json!({ "mails": mails })),
            Work::Delete { lines } => drive::delete_expired(&of.root()?, &of.email, &lines, step).map(|mails| json!({ "mails": mails })),
        }
    }
}

fn start(state: &Arc<DaemonState>, params: &Value) -> Result<Value, String> {
    let of = Of::read(params)?;
    let job_id = params["jobId"].as_str().filter(|id| crate::job_support::is_job_id(id)).ok_or("Missing jobId")?.to_string();
    let work: Work = serde_json::from_value(params["work"].clone()).map_err(|e| format!("Bad request: {e}"))?;
    let claim = match &work {
        Work::Settle {} | Work::Delete { .. } => Some(super::backup::claim_run(state, &of.account_id).ok_or("errors.recordsBusy")?),
        _ => None,
    };
    let (kind, cancel) = (work.name(), Arc::new(AtomicBool::new(false)));
    {
        let mut jobs = lock(jobs());
        if jobs.values().any(|j| j.email == of.email) {
            return Err("errors.recordsBusy".into());
        }
        jobs.insert(job_id.clone(), Running { email: of.email.clone(), kind, cancel: cancel.clone() });
    }
    let (bus, id, account) = (state.events.clone(), job_id.clone(), of.account_id.clone());
    std::thread::spawn(move || {
        background_qos();
        let mut throttle = ProgressThrottle::default();
        let frame = |extra: Value| {
            let mut frame = json!({"jobId": id, "accountId": account, "kind": kind});
            if let (Some(frame), Some(extra)) = (frame.as_object_mut(), extra.as_object()) {
                frame.extend(extra.clone());
            }
            bus.emit(PROGRESS, frame);
        };
        // A panic must still end the job: the shell holds the folder for it.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            work.run(&of, |done, total| {
                if throttle.should_emit(false, Duration::from_millis(400), Instant::now()) {
                    frame(json!({"done": done, "total": total}));
                }
                let backup_wants = claim.as_ref().is_some_and(|c| c.cancel().load(Ordering::Relaxed));
                !cancel.load(Ordering::Relaxed) && !backup_wants
            })
        }))
        .unwrap_or_else(|_| Err("The job stopped unexpectedly".into()));
        lock(jobs()).remove(&id);
        drop(claim);
        match result {
            Ok(result) => frame(json!({"finished": true, "result": result})),
            Err(e) => frame(json!({"finished": true, "error": e})),
        }
    });
    Ok(json!({ "jobId": job_id }))
}

// ── After a backup ───────────────────────────────────────────────────────────

fn days_since(at: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(at).map_or(i64::MAX, |at| (chrono::Utc::now() - at.to_utc()).num_days())
}

/// The daily timestamp and the monthly check, while the run still holds the backup folder. The
/// answer is what the run reports as its failure: an archive that was changed.
pub(crate) async fn after_run(root: Option<String>, email: String, cancel: Arc<AtomicBool>, pulse: Arc<dyn Fn() + Send + Sync>) -> Option<String> {
    // The run's last frame is out: without a backup folder nothing may keep the account claimed.
    let of = Of { account_id: String::new(), email, mirror_root: Some(PathBuf::from(root?)) };
    let look = blocking(move || {
        let archive = Archive::find(&drive::app_dir(), &of.root().ok()?, &of.email).ok()??;
        let records = archive.records().ok()?;
        Some((archive, records))
    });
    // A drive that stopped answering ends the wait, not the account's backups.
    let (archive, records) = tokio::time::timeout(Duration::from_secs(60), look).await.ok()?.ok()??;
    let archive = Arc::new(archive);
    let last_line = records.last.as_ref().map_or(0, |l| l.0);
    let stamp_due = records.stamped.as_ref().is_none_or(|(line, at)| *line < last_line && days_since(at) >= STAMP_EVERY_DAYS);
    if records.stamping && stamp_due {
        if let Err(e) = timestamp(archive.clone(), stamp::SERVICE).await {
            tracing::warn!("[records] no timestamp today: {e}");
        }
    }
    // Never checked: the month counts from the archive's first line.
    let checked = match &records.checked {
        Some((at, _)) => Some(at.clone()),
        None => blocking({ let a = archive.clone(); move || a.read().ok()?.lines.first().map(|l| l.at.clone()) }).await.ok()?,
    };
    if !records.keeping || checked.is_none_or(|at| days_since(&at) < CHECK_EVERY_DAYS) {
        return None;
    }
    let report = tokio::task::spawn_blocking(move || {
        check::run(&archive, None, |_, _| {
            pulse();
            // The person's own work first: a check reads the whole drive.
            std::thread::yield_now();
            !cancel.load(Ordering::Relaxed)
        })
    })
    .await
    .ok()?;
    match report {
        Ok(report) => (!report.good).then(|| "errors.recordsCheckFailed".to_string()),
        Err(e) => {
            tracing::warn!("[records] the monthly check did not finish: {e}");
            None
        }
    }
}

/// Have the newest line's hash signed with the time, and keep the signature in the log.
async fn timestamp(archive: Arc<Archive>, service: &str) -> Result<(), String> {
    let reader = archive.clone();
    let last = blocking(move || reader.read().map(|log| log.lines.last().map(|l| (l.n, l.hash.clone())))).await??;
    let Some((line, hash)) = last else { return Ok(()) };
    let client = mailvault_core::net_activity::http_client_with("backup", reqwest::Client::builder().timeout(Duration::from_secs(30)));
    let question = stamp::request(&hash).ok_or(stamp::E_STAMP)?;
    let answer = client.post(service).header("Content-Type", stamp::CONTENT_TYPE).body(question).send().await.map_err(|e| e.to_string())?;
    let answer = answer.error_for_status().map_err(|e| e.to_string())?.bytes().await.map_err(|e| e.to_string())?;
    blocking(move || {
        use base64::Engine as _;
        let token = stamp::token(&answer, &hash, mailvault_core::clock::now_secs())?;
        archive.append(&[Event::Stamped { line, token: base64::engine::general_purpose::STANDARD.encode(token) }])
    })
    .await?
}

// ── Routes ───────────────────────────────────────────────────────────────────

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    let answer = match method {
        "backup.records.code" => Ok(json!(seal::new_code())),
        "backup.records.get" => {
            let params = params.clone();
            blocking(move || view(&Of::read(&params)?)).await.and_then(|r| r)
        }
        "backup.records.change" => {
            let (state, params) = (state.clone(), params.clone());
            blocking(move || {
                let of = Of::read(&params)?;
                let wanted: Change = serde_json::from_value(params["change"].clone()).map_err(|e| format!("Bad request: {e}"))?;
                let _claim = match needs_quiet(&params) {
                    true => Some(super::backup::claim_run(&state, &of.account_id).ok_or("errors.recordsBusy")?),
                    false => None,
                };
                change(&of, wanted)?;
                view(&of)
            })
            .await
            .and_then(|r| r)
        }
        "backup.records.log" => {
            let params = params.clone();
            blocking(move || {
                let of = Of::read(&params)?;
                let wanted: Wanted = serde_json::from_value(params.get("filter").cloned().unwrap_or(json!({}))).map_err(|e| format!("Bad request: {e}"))?;
                drive::flush()?;
                let log = of.find()?.read()?;
                if params["table"] == true {
                    return Ok(json!({ "table": log.table(&wanted) }));
                }
                let rows = log.rows(&wanted);
                let (from, most) = (params["offset"].as_u64().unwrap_or(0) as usize, params["limit"].as_u64().unwrap_or(200).min(1000) as usize);
                Ok(json!({ "total": rows.len(), "rows": rows.into_iter().skip(from).take(most).collect::<Vec<_>>() }))
            })
            .await
            .and_then(|r| r)
        }
        "backup.records.expired" => {
            let params = params.clone();
            blocking(move || {
                let records = { drive::flush()?; Of::read(&params)?.find()?.records()? };
                let rows: Vec<Value> = records.expired(today()).iter().map(|k| json!({"line": k.line, "folder": k.mail.folder, "date": k.mail.date, "until": k.until().map(|d| d.to_string())})).collect();
                Ok(json!({ "rows": rows }))
            })
            .await
            .and_then(|r| r)
        }
        "backup.records.start" => start(state, params),
        "backup.records.cancel" => {
            let found = params["jobId"].as_str().and_then(|id| lock(jobs()).get(id).map(|j| j.cancel.store(true, Ordering::Relaxed)));
            Ok(json!({ "stopping": found.is_some() }))
        }
        _ => return None,
    };
    Some(done(id, answer))
}

#[cfg(test)]
#[path = "records_tests.rs"]
mod tests;
