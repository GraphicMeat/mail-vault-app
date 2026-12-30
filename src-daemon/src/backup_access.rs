//! Execution-bound native authority. Roots and sessions are never journaled.
use super::*;
use mailvault_core::backup_access::{self as wire, Attach, Attempt, Query, Resolution};
struct Record {
    attempt: Attempt,
    phase: String,
    root: Option<String>,
    slot: Option<String>,
    lost: bool,
    /// The app could not open the folder in `slot`: a run may go on without it
    /// until then (epoch ms).
    away_until: i64,
}
/// Long enough for a run to start, short enough that a drive plugged in
/// meanwhile is asked for again.
const AWAY_MS: i64 = 5 * 60_000;
pub(super) struct State {
    pub(super) incarnation: String,
    records: Mutex<HashMap<Attempt, Record>>,
    owners: Mutex<HashSet<String>>,
}
impl Default for State {
    fn default() -> Self {
        Self {
            incarnation: uuid::Uuid::new_v4().to_string(),
            records: Mutex::default(),
            owners: Mutex::default(),
        }
    }
}
fn receipt(record: &Record) -> Value {
    json!({"attempt":record.attempt,"state":record.phase,"safeRelease":matches!(record.phase.as_str(),"drained"|"fenced"|"rejected")})
}
impl State {
    pub(super) fn receipts(&self) -> Value {
        json!(self
            .records
            .lock()
            .unwrap()
            .values()
            .map(receipt)
            .collect::<Vec<_>>())
    }
}
pub(super) enum Request {
    Attach(Attach),
    Status(Query),
}
pub(crate) fn owner_connected(state: &Arc<DaemonState>, owner: &str) {
    state
        .backup_worker
        .access
        .owners
        .lock()
        .unwrap()
        .insert(owner.into());
}
pub(crate) fn owner_lost(state: &Arc<DaemonState>, owner: &str) {
    state
        .backup_worker
        .access
        .owners
        .lock()
        .unwrap()
        .remove(owner);
    let mut records = state.backup_worker.access.records.lock().unwrap();
    for r in records.values_mut().filter(|r| {
        r.attempt.owner_id == owner
            && !matches!(r.phase.as_str(), "drained" | "fenced" | "rejected")
    }) {
        r.lost = true;
        if let Some(t) = state
            .backup_worker
            .controls
            .lock()
            .unwrap()
            .get(&r.attempt.run_id)
        {
            t.store(true, SeqCst);
        }
    }
    if let Some(tx) = state.backup_worker.tx.get() {
        let _ = tx.send(Cmd::OwnerLost(owner.into()));
    }
}
pub(super) fn interrupt_owner(state: &Arc<DaemonState>, ledger: &mut Ledger, owner: &str) {
    let executions = state
        .backup_worker
        .access
        .records
        .lock()
        .unwrap()
        .values()
        .filter(|r| r.attempt.owner_id == owner && r.lost)
        .map(|r| r.attempt.execution_id.clone())
        .collect::<HashSet<_>>();
    if let Some(active) = ledger
        .active
        .as_mut()
        .filter(|i| executions.contains(&i.execution_id))
    {
        if active.stage != "uncertain" {
            active.stage = "stopping".into();
            set_phase(state, &active.execution_id, "stopping");
        }
    }
    for i in ledger
        .queue
        .iter_mut()
        .filter(|i| executions.contains(&i.execution_id))
    {
        no_start(state, i);
        renew(state, i);
        for request in &i.requests {
            ledger.requests.insert(request.clone(), response(i));
        }
    }
}
pub(super) async fn process(
    state: &Arc<DaemonState>,
    ledger: &mut Ledger,
    request: Request,
) -> Result<Value, String> {
    let (attempt, fence) = match &request {
        Request::Attach(a) => (&a.attempt, false),
        Request::Status(q) => (&q.attempt, q.fence_unstarted),
    };
    let access = &state.backup_worker.access;
    let key = attempt.clone();
    if key.incarnation != access.incarnation {
        return Ok(json!({"attempt":key,"state":"foreign_incarnation","safeRelease":false}));
    }
    {
        let records = access.records.lock().unwrap();
        if let Some(r) = records.get(&key) {
            return Ok(receipt(r));
        }
    }
    let current = ledger
        .active
        .iter()
        .chain(ledger.queue.iter())
        .find(|i| i.run_id == key.run_id && i.execution_id == key.execution_id);
    let live = current.is_some_and(|i| !cancelled(state, i));
    let conflict = access.records.lock().unwrap().values().any(|r| {
        r.attempt.execution_id == key.execution_id
            && !matches!(r.phase.as_str(), "drained" | "fenced" | "rejected")
    });
    let mut record = Record {
        attempt: key.clone(),
        phase: "pending".into(),
        root: None,
        slot: None,
        lost: false,
        away_until: 0,
    };
    match request {
        Request::Status(_) if fence => {
            record.phase = "fenced".into();
        }
        Request::Status(_) => {
            return Ok(json!({"attempt":key,"state":"unknown","safeRelease":false}));
        }
        Request::Attach(attach) => {
            if !live || conflict || !access.owners.lock().unwrap().contains(&key.owner_id) {
                record.phase = "rejected".into();
            } else {
                let path = state.app_dir.clone();
                let stamp = common::blocking(move || wire::slot_stamp(&path)).await?;
                // An archive has no second place: its run waits for the drive.
                let waits = match (&attach.resolution, current) {
                    (Resolution::Unavailable, Some(i)) => admission_facts(state).await.map_or(true, |(settings, ..)| {
                        policy::backup_plan(&settings, &i.account_id).map_or(true, |plan| plan.archive)
                    }),
                    _ => false,
                };
                match (stamp, &attach.resolution) {
                    (Ok(Some(stamp)), Resolution::Authorized { root })
                        if Some(&stamp) == attach.slot_stamp.as_ref() && !root.is_empty() =>
                    {
                        record.phase = "accepted".into();
                        record.root = Some(root.clone());
                        record.slot = Some(stamp);
                    }
                    // Rejected: the app holds nothing that it has to release.
                    (Ok(Some(stamp)), Resolution::Unavailable)
                        if Some(&stamp) == attach.slot_stamp.as_ref() && !waits =>
                    {
                        record.phase = "rejected".into();
                        record.slot = Some(stamp);
                        record.away_until = state.clock.now_ms() + AWAY_MS;
                    }
                    (Ok(None), Resolution::NotConfigured) if attach.slot_stamp.is_none() => {
                        record.phase = "rejected".into();
                    }
                    _ => {
                        record.phase = "rejected".into();
                    }
                }
            }
        }
    }
    // Owner loss can arrive while the fallible slot read was off-thread.
    if record.root.is_some() && !access.owners.lock().unwrap().contains(&key.owner_id) {
        record.root = None;
        record.phase = "rejected".into();
    }
    let out = receipt(&record);
    let away = record.away_until > 0;
    let mut records = access.records.lock().unwrap();
    // Only the latest answer about a run counts.
    for r in records.values_mut().filter(|r| r.attempt.execution_id == key.execution_id) {
        r.away_until = 0;
    }
    records.insert(key, record);
    drop(records);
    if away || out["state"] == "accepted" {
        if let Some(i) = ledger
            .queue
            .iter_mut()
            .find(|i| i.execution_id == attempt_execution(&out))
        {
            i.stage = "queued".into();
        }
    }
    Ok(out)
}
fn attempt_execution(value: &Value) -> &str {
    value["attempt"]["executionId"].as_str().unwrap_or("")
}
pub(super) async fn route(
    state: &Arc<DaemonState>,
    method: &str,
    params: &Value,
    id: Value,
) -> Option<RpcResponse> {
    let request = match method {
        "backup.attach_access" => serde_json::from_value::<Attach>(params.clone())
            .ok()
            .filter(|a| a.attempt.valid())
            .map(Request::Attach),
        "backup.access_status" => serde_json::from_value::<Query>(params.clone())
            .ok()
            .filter(|q| q.attempt.valid())
            .map(Request::Status),
        _ => return None,
    };
    let Some(request) = request else {
        return Some(RpcResponse::error(
            id,
            ipc::INVALID_PARAMS,
            "errors.settingsInvalid",
        ));
    };
    start(state.clone());
    let (tx, rx) = oneshot::channel();
    let result = if state
        .backup_worker
        .tx
        .get()
        .unwrap()
        .send(Cmd::Access { request, reply: tx })
        .is_ok()
    {
        rx.await
            .unwrap_or_else(|_| Err("errors.settingsNotLoaded".into()))
    } else {
        Err("errors.settingsNotLoaded".into())
    };
    Some(match result {
        Ok(v) => RpcResponse::success(id, v),
        Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
    })
}
pub(super) async fn root(
    state: &Arc<DaemonState>,
    intent: &Intent,
) -> Result<Option<String>, Option<Attempt>> {
    let path = state.app_dir.clone();
    let stamp = common::blocking(move || wire::slot_stamp(&path))
        .await
        .and_then(|result| result);
    let access = &state.backup_worker.access;
    let records = access.records.lock().unwrap();
    let authority = records
        .values()
        .find(|r| r.attempt.execution_id == intent.execution_id && r.root.is_some());
    if let Some(r) = authority {
        if !r.lost
            && stamp
                .as_ref()
                .is_ok_and(|stamp| r.slot.as_ref() == stamp.as_ref())
            && access.owners.lock().unwrap().contains(&r.attempt.owner_id)
        {
            return Ok(r.root.clone());
        }
        return Err(Some(r.attempt.clone()));
    }
    let stamp = match stamp {
        Ok(None) => return Ok(None),
        Ok(stamp) => stamp,
        Err(_) => return Err(None),
    };
    // Its drive is away: the vault alone. The next run with the drive copies
    // what it missed.
    let now = state.clock.now_ms();
    let away = records
        .values()
        .find(|r| r.attempt.execution_id == intent.execution_id && r.away_until > now);
    match away {
        Some(r) if r.slot == stamp => Ok(None),
        other => Err(other.map(|r| r.attempt.clone())),
    }
}
/// A no-start probe may finish after the command loop accepted fresh native
/// authority. Only that newer live acquisition can survive its stale result;
/// the requeued driver must still revalidate the saved slot before any IO.
pub(super) fn newer_authority(
    state: &Arc<DaemonState>,
    intent: &Intent,
    observed: &Option<Attempt>,
) -> bool {
    let access = &state.backup_worker.access;
    access.records.lock().unwrap().values().any(|r| {
        r.attempt.execution_id == intent.execution_id
            && r.attempt.run_id == intent.run_id
            && (r.root.is_some() || r.away_until > state.clock.now_ms())
            && !r.lost
            && r.phase != "uncertain"
            && Some(&r.attempt) != observed.as_ref()
            && access.owners.lock().unwrap().contains(&r.attempt.owner_id)
    })
}

pub(super) fn set_phase(state: &Arc<DaemonState>, execution: &str, phase: &str) {
    for r in state
        .backup_worker
        .access
        .records
        .lock()
        .unwrap()
        .values_mut()
        .filter(|r| r.attempt.execution_id == execution && r.root.is_some())
    {
        if !matches!(
            r.phase.as_str(),
            "drained" | "fenced" | "rejected" | "uncertain"
        ) {
            r.phase = phase.into();
        }
    }
}
fn complete(state: &Arc<DaemonState>, intent: &Intent, uncertain: bool) -> (bool, bool) {
    let mut attached = false;
    let mut lost = false;
    let mut indications = Vec::new();
    for r in state
        .backup_worker
        .access
        .records
        .lock()
        .unwrap()
        .values_mut()
        .filter(|r| {
            r.attempt.execution_id == intent.execution_id && r.attempt.run_id == intent.run_id
        })
    {
        if matches!(r.phase.as_str(), "fenced" | "rejected") {
            continue;
        }
        attached = true;
        lost |= r.lost;
        if uncertain {
            r.phase = "uncertain".into();
        } else if r.phase != "drained" {
            r.phase = "drained".into();
            r.root = None;
            indications.push(receipt(r));
        }
    }
    for indication in indications {
        state.events.emit("backup-access-release", indication);
    }
    (attached, lost)
}
pub(super) fn joined(state: &Arc<DaemonState>, intent: &Intent, exit: &RunExit) -> (bool, bool) {
    complete(
        state,
        intent,
        matches!(exit,RunExit::Completed(joined) if joined.uncertain),
    )
}
pub(super) fn no_start(state: &Arc<DaemonState>, intent: &Intent) {
    complete(state, intent, false);
}
pub(super) fn renew(state: &Arc<DaemonState>, intent: &mut Intent) {
    intent.execution_id = uuid::Uuid::new_v4().to_string();
    intent.stage = "pending_access".into();
    intent.checkpoint = 0;
    state
        .backup_worker
        .controls
        .lock()
        .unwrap()
        .insert(intent.run_id.clone(), Arc::new(AtomicBool::new(false)));
}
