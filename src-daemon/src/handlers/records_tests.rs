use super::*;
use crate::test_support::handle_request_for_test;

const EMAIL: &str = "a@x.test";

struct Rig {
    _tmp: tempfile::TempDir,
    drive: PathBuf,
    state: Arc<DaemonState>,
    email: String,
}

fn rig() -> Rig {
    drive::use_app_dir(&std::env::temp_dir().join(format!("mailvault-records-daemon-{}", std::process::id())));
    let tmp = tempfile::tempdir().unwrap();
    let drive = tmp.path().canonicalize().unwrap().join("drive");
    std::fs::create_dir_all(&drive).unwrap();
    let app = tmp.path().join("app");
    std::fs::create_dir_all(&app).unwrap();
    // An address of its own: running jobs are per address, and tests share the process.
    Rig { state: DaemonState::for_test(app.clone(), app, true), drive, email: format!("{}-{EMAIL}", uuid::Uuid::new_v4().simple()), _tmp: tmp }
}

impl Rig {
    async fn call(&self, what: &str, extra: Value) -> Result<Value, String> {
        let mut params = json!({"accountId": "acc", "email": self.email, "mirrorRoot": self.drive});
        params.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let reply = handle_request_for_test(&self.state, &format!("backup.records.{what}"), params).await;
        reply.result.ok_or_else(|| reply.error.unwrap().message)
    }
    async fn change(&self, change: Value) -> Result<Value, String> {
        self.call("change", json!({ "change": change })).await
    }
    /// Runs a job to its last frame.
    async fn job(&self, work: Value) -> Result<Value, String> {
        let mut events = self.state.events.subscribe();
        let id = uuid::Uuid::new_v4().to_string();
        self.call("start", json!({"jobId": id, "work": work})).await?;
        loop {
            let line = tokio::time::timeout(Duration::from_secs(20), events.recv()).await.expect("the job must end").unwrap();
            let Some((name, frame)) = mailvault_core::daemon_ipc::parse_event(&line) else { continue };
            if name == PROGRESS && frame["jobId"] == json!(id) && frame["finished"] == true {
                return frame.get("error").and_then(Value::as_str).map_or(Ok(frame["result"].clone()), |e| Err(e.to_string()));
            }
        }
    }
    fn mail(&self, uid: u32, year: i32) -> PathBuf {
        let cur = self.drive.join(&self.email).join("INBOX").join("cur");
        std::fs::create_dir_all(&cur).unwrap();
        let path = cur.join(mailvault_core::maildir::mirror_filename(uid, &[]));
        std::fs::write(&path, format!("Date: Fri, 05 Jul {year} 10:00:00 +0000\r\nFrom: ann@x.test\r\nSubject: Rechnung {uid}\r\n\r\nBody {uid}\r\n")).unwrap();
        path
    }
    async fn enabled(&self) -> String {
        let code = self.call("code", json!({})).await.unwrap().as_str().unwrap().to_string();
        self.change(json!({"do": "enable", "code": code})).await.unwrap();
        self.job(json!({"kind": "settle"})).await.unwrap();
        code
    }
}

#[tokio::test]
async fn an_archive_from_start_to_an_export() {
    let r = rig();
    assert_eq!(r.call("get", json!({})).await.unwrap(), json!({"available": true, "on": false, "job": null}));
    r.mail(1, 2010);
    r.mail(2, 2026);
    let code = r.enabled().await;
    let view = r.call("get", json!({})).await.unwrap();
    assert_eq!((&view["mails"], &view["settled"], &view["password"]), (&json!(2), &json!(true), &json!(false)));

    let view = r.change(json!({"do": "period", "folder": null, "years": 10})).await.unwrap();
    assert_eq!((&view["years"], &view["expired"]), (&json!(10), &json!(1)));
    assert!(r.change(json!({"do": "period", "folder": null, "years": 101})).await.unwrap_err().starts_with("E_RECORDS_YEARS"));

    let report = r.job(json!({"kind": "check", "code": code})).await.unwrap();
    assert_eq!((&report["good"], &report["unchanged"]), (&json!(true), &json!(2)));
    assert_eq!(r.call("get", json!({})).await.unwrap()["report"]["good"], json!(true));

    let rows = r.job(json!({"kind": "list", "filter": {"words": "rechnung"}})).await.unwrap()["rows"].clone();
    let lines: Vec<Value> = rows.as_array().unwrap().iter().map(|row| row["line"].clone()).collect();
    let dest = r.drive.parent().unwrap().join("out.zip");
    let made = r.job(json!({"kind": "export", "filter": {"words": "rechnung"}, "lines": lines, "report": "all well", "dest": dest})).await.unwrap();
    assert_eq!(made["mails"], json!(2));
    assert!(dest.exists());

    let log = r.call("log", json!({"filter": {"events": ["exported", "period"]}, "limit": 1})).await.unwrap();
    assert_eq!((&log["total"], &log["rows"][0]["event"]), (&json!(2), &json!("exported")));
    let table = r.call("log", json!({"table": true})).await.unwrap();
    assert!(table["table"].as_str().unwrap().contains("\"period\""));
}

#[tokio::test]
async fn only_expired_mail_is_deleted_and_never_during_a_hold() {
    let r = rig();
    let (old, new) = (r.mail(1, 2010), r.mail(2, 2026));
    r.enabled().await;
    r.change(json!({"do": "period", "folder": null, "years": 5})).await.unwrap();
    let expired = r.call("expired", json!({})).await.unwrap()["rows"].clone();
    assert_eq!(expired.as_array().unwrap().len(), 1);
    let lines = json!([expired[0]["line"], 1, 2, 3, 4, 5]);

    r.change(json!({"do": "hold", "on": true, "reason": "case 7"})).await.unwrap();
    assert_eq!(r.job(json!({"kind": "delete", "lines": lines})).await.unwrap()["mails"], json!(0));
    assert!(old.exists());
    r.change(json!({"do": "hold", "on": false, "reason": "closed"})).await.unwrap();
    assert_eq!(r.job(json!({"kind": "delete", "lines": lines})).await.unwrap()["mails"], json!(1));
    assert!(!old.exists() && new.exists());
    assert_eq!(r.job(json!({"kind": "check"})).await.unwrap()["good"], json!(true));
    // A backup leaves it where it is on the server.
    assert_eq!(drive::deleted_in(&new.parent().unwrap().to_path_buf()), HashSet::from([1]));
}

#[tokio::test]
async fn a_password_encrypts_what_is_there_and_an_export_asks_for_it() {
    let r = rig();
    let path = r.mail(1, 2026);
    r.enabled().await;
    let code = r.call("code", json!({})).await.unwrap();
    let view = r.change(json!({"do": "password", "password": "geheim", "code": code})).await.unwrap();
    assert_eq!((&view["password"], &view["plainLeft"], &view["open"]), (&json!(true), &json!(1), &json!(true)));
    r.job(json!({"kind": "settle"})).await.unwrap();
    assert!(!std::fs::read_to_string(&path).unwrap().contains("Rechnung"));
    assert_eq!(r.call("get", json!({})).await.unwrap()["plainLeft"], json!(0));

    r.change(json!({"do": "lock"})).await.unwrap();
    assert!(r.job(json!({"kind": "list", "filter": {}})).await.unwrap_err().starts_with("E_RECORDS_LOCKED"));
    assert!(r.change(json!({"do": "unlock", "secret": "falsch"})).await.unwrap_err().starts_with("E_RECORDS_PASSWORD"));
    r.change(json!({"do": "unlock", "secret": code})).await.unwrap();
    assert_eq!(r.job(json!({"kind": "list", "filter": {}})).await.unwrap()["rows"][0]["subject"], json!("Rechnung 1"));
}

#[tokio::test]
async fn a_job_and_a_backup_never_meet_and_a_missing_drive_is_said() {
    let r = rig();
    r.enabled().await;
    let claim = super::super::backup::claim_run(&r.state, "acc").unwrap();
    assert_eq!(r.job(json!({"kind": "settle"})).await.unwrap_err(), "errors.recordsBusy");
    drop(claim);
    std::fs::rename(&r.drive, r.drive.with_file_name("away")).unwrap();
    assert_eq!(r.call("get", json!({})).await.unwrap()["available"], json!(false));
    assert_eq!(r.job(json!({"kind": "check"})).await.unwrap_err(), NO_FOLDER);
}

/// The timestamp service is asked with the hash of the newest line and nothing else.
#[tokio::test]
async fn a_service_that_answers_nonsense_leaves_the_log_alone() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let r = rig();
    r.enabled().await;
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = format!("http://{}", server.local_addr().unwrap());
    let asked = tokio::spawn(async move {
        let (mut socket, _) = server.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let n = socket.read(&mut buf).await.unwrap();
        socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nno").await.unwrap();
        buf.truncate(n);
        String::from_utf8_lossy(&buf).to_lowercase()
    });
    let of = Of { account_id: "acc".into(), email: r.email.clone(), mirror_root: Some(r.drive.clone()) };
    let archive = Arc::new(of.find().unwrap());
    let before = archive.read().unwrap().lines.len();
    assert!(timestamp(archive.clone(), &at).await.unwrap_err().starts_with("E_RECORDS_STAMP"));
    assert_eq!(archive.read().unwrap().lines.len(), before);
    let asked = asked.await.unwrap();
    assert!(asked.contains("application/timestamp-query") && !asked.contains("x.test"), "{asked}");
}
