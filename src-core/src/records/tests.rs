use super::export::Filter;
use super::*;

struct Fixture {
    /// Its own for each test: `drive` keeps the archives it writes to by address.
    email: String,
    _tmp: tempfile::TempDir,
    app: PathBuf,
    root: PathBuf,
    code: String,
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let (app, root) = (tmp.path().join("app"), tmp.path().join("drive"));
    fs::create_dir_all(&root).unwrap();
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let email = format!("a{}@x.test", NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    Fixture { email, app, root, code: seal::new_code(), _tmp: tmp }
}

impl Fixture {
    fn create(&self) -> Archive {
        Archive::create(&self.app, &self.root, &self.email, &self.code).unwrap()
    }
    fn open(&self) -> Archive {
        Archive::find(&self.app, &self.root, &self.email).unwrap().unwrap()
    }
    fn log(&self) -> PathBuf {
        self.root.join(DIR).join(&self.email).join(LOG)
    }
    fn path(&self, folder: &str, uid: u32) -> PathBuf {
        self.root.join(&self.email).join(folder).join("cur").join(crate::maildir::mirror_filename(uid, &["seen".into()]))
    }
    fn put(&self, folder: &str, uid: u32, raw: &[u8]) -> Mail {
        let path = self.path(folder, uid);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, raw).unwrap();
        Archive::describe(folder, uid, raw, None)
    }
    /// Three mails, saved and logged: 2019, 2024 and 2026.
    fn three(&self) -> Archive {
        let archive = self.create();
        let saved: Vec<Event> = [(1, 2019), (2, 2024), (3, 2026)].map(|(uid, year)| Event::Saved { mail: self.put("INBOX", uid, &mail(uid, year)) }).into();
        archive.append(&saved).unwrap();
        archive
    }
    fn check(&self, code: bool) -> check::Report {
        check::run(&self.open(), code.then_some(self.code.as_str()), |_, _| true).unwrap()
    }
}

fn mail(uid: u32, year: i32) -> Vec<u8> {
    format!("Date: Fri, 05 Jul {year} 10:00:00 +0000\r\nFrom: Ann <ann@x.test>\r\nTo: b@x.test\r\nSubject: Rechnung {uid}\r\n\r\nBody {uid}\r\n").into_bytes()
}

fn edit(path: &Path, change: impl FnOnce(String) -> String) {
    let text = fs::read_to_string(path).unwrap();
    fs::write(path, change(text)).unwrap();
}

#[test]
fn an_untouched_archive_proves_everything_and_the_code_proves_the_seals() {
    let f = fixture();
    assert!(!exists(&f.root, &f.email) && Archive::find(&f.app, &f.root, &f.email).unwrap().is_none());
    f.three();
    assert!(exists(&f.root, &f.email));
    assert_eq!(Archive::create(&f.app, &f.root, &f.email, &f.code).err().unwrap(), E_EXISTS);

    let report = f.check(false);
    assert!(report.ok(), "{report:?}");
    assert_eq!((report.lines, report.unchanged, report.seals.unchecked), (5, 3, 5));
    // The check itself is one more line.
    let report = f.check(true);
    assert!(report.ok(), "{report:?}");
    assert_eq!((report.seals.right, report.seals.unchecked), (6, 0));
    assert_eq!(check::run(&f.open(), Some(&seal::new_code()), |_, _| true).err().unwrap(), E_CODE);
}

#[test]
fn each_way_to_tamper_with_a_file_is_named() {
    let f = fixture();
    f.three();
    let mut raw = fs::read(f.path("INBOX", 1)).unwrap();
    raw[80] ^= 1;
    fs::write(f.path("INBOX", 1), raw).unwrap();
    fs::remove_file(f.path("INBOX", 2)).unwrap();
    f.put("INBOX", 9, b"slipped in");
    let report = f.check(false);
    let uids = |items: &[check::Item]| items.iter().map(|i| i.uid).collect::<Vec<_>>();
    assert_eq!((uids(&report.changed), uids(&report.missing), uids(&report.unknown), report.unchanged), (vec![1], vec![2], vec![9], 1));
    assert!(report.log_ok() && !report.ok());
}

#[test]
fn flags_rename_a_file_and_change_nothing() {
    let f = fixture();
    f.three();
    fs::rename(f.path("INBOX", 1), f.root.join(&f.email).join("INBOX/cur").join(crate::maildir::mirror_filename(1, &[]))).unwrap();
    assert!(f.check(false).ok());
}

#[test]
fn each_way_to_tamper_with_the_log_is_seen() {
    let cases: [(&str, fn(String) -> String); 4] = [
        ("edited", |t| t.replacen("\"uid\":2", "\"uid\":7", 1)),
        ("removed", |t| t.lines().enumerate().filter(|(i, _)| *i != 3).map(|(_, l)| format!("{l}\n")).collect()),
        ("put in twice", |t| {
            let third = t.lines().nth(2).unwrap().to_string();
            format!("{}\n{t}", third)
        }),
        ("garbage", |t| t.replacen("{\"n\":3", "xx", 1)),
    ];
    for (name, change) in cases {
        let f = fixture();
        f.three();
        edit(&f.log(), change);
        assert!(!f.check(false).faults.is_empty(), "{name}");
    }
}

/// Cutting the end off leaves a log that is right in itself; this computer knows better.
#[test]
fn a_shortened_log_is_seen_also_after_more_was_written() {
    let f = fixture();
    f.three();
    edit(&f.log(), |t| t.lines().take(3).map(|l| format!("{l}\n")).collect());
    assert_eq!(f.check(false).lost_line, Some(5));
    f.open().append(&[Event::RunStarted {}]).unwrap();
    let report = f.check(false);
    assert!(report.faults.is_empty() && !report.log_ok());
    assert_eq!(report.lost_line, Some(5));
}

/// Somebody with the drive and today's computer writes a whole new, consistent history: the hashes
/// are right, and only the recovery code tells.
#[test]
fn a_rewritten_past_breaks_the_seals() {
    let f = fixture();
    let archive = f.three();
    let mut prev = String::new();
    edit(&f.log(), |t| {
        t.lines()
            .map(|l| {
                let mut parts = l.rsplitn(3, '\t');
                let (seal, _, body) = (parts.next().unwrap(), parts.next(), parts.next().unwrap().replace("\"uid\":2", "\"uid\":7"));
                prev = hash_line(&prev, &body);
                format!("{body}\t{prev}\t{seal}\n")
            })
            .collect()
    });
    let mut state = archive.state().unwrap();
    state.hash = prev.clone();
    archive.save_state(&state).unwrap();
    assert!(f.check(false).log_ok(), "consistent in itself");
    assert_eq!(f.check(true).seals.broken, Some(4));
}

#[test]
fn a_write_the_power_cut_loses_nothing_and_is_no_fault() {
    let f = fixture();
    let archive = f.three();
    // Half a line, and the computer's own note not written.
    edit(&f.log(), |t| format!("{t}{{\"n\":6,\"at\":\"20"));
    archive.append(&[Event::RunStarted {}]).unwrap();
    assert!(f.check(true).ok());

    // The log was written and the computer's note of it was not.
    let before = archive.state().unwrap();
    archive.append(&[Event::RunStarted {}, Event::RunStarted {}]).unwrap();
    archive.save_state(&before).unwrap();
    archive.append(&[Event::RunStarted {}]).unwrap();
    let report = f.check(true);
    assert!(report.ok() && report.seals.unchecked == 0, "{report:?}");
}

#[test]
fn a_new_computer_goes_on_and_a_new_code_covers_what_follows() {
    let f = fixture();
    f.three();
    fs::remove_dir_all(&f.app).unwrap();
    f.open().append(&[Event::RunStarted {}]).unwrap();
    let report = f.check(true);
    assert!(report.ok(), "{report:?}");
    assert_eq!((report.seals.right, report.seals.unchecked), (5, 2));
    let code = seal::new_code();
    f.open().new_code(&code, None).unwrap();
    let report = check::run(&f.open(), Some(&code), |_, _| true).unwrap();
    assert!(report.ok() && report.seals.right == 1, "{report:?}");
}

#[test]
fn a_period_runs_to_the_end_of_the_year_and_never_gets_shorter_for_mail_already_here() {
    let f = fixture();
    let archive = f.three();
    let records = || Records::of(&archive.read().unwrap());
    let day = |y, m, d| chrono::NaiveDate::from_ymd_opt(y, m, d).unwrap();
    assert_eq!(records().refuses("INBOX", 1, day(2026, 1, 1)), None, "no period set");

    archive.append(&[Event::Period { folder: None, years: Some(6) }]).unwrap();
    assert_eq!(records().refuses("INBOX", 1, day(2025, 12, 31)), Some(Refusal::Period { until: "2025-12-31".into() }));
    assert_eq!(records().refuses("INBOX", 1, day(2026, 1, 1)), None);
    assert_eq!(records().expired(day(2026, 1, 1)).iter().map(|k| k.mail.uid).collect::<Vec<_>>(), [1]);

    archive.append(&[Event::Period { folder: None, years: Some(0) }, Event::Saved { mail: f.put("INBOX", 4, &mail(4, 2026)) }]).unwrap();
    assert!(records().refuses("INBOX", 2, day(2026, 1, 1)).is_some(), "still six years");
    assert_eq!(records().refuses("INBOX", 4, day(2026, 1, 1)), None, "saved after");

    archive.append(&[Event::Period { folder: None, years: Some(8) }, Event::Period { folder: Some("Bills".into()), years: Some(10) }, Event::Saved { mail: f.put("Bills", 1, &mail(1, 2020)) }]).unwrap();
    assert!(records().refuses("INBOX", 1, day(2027, 12, 31)).is_some(), "raised for all");
    assert!(records().refuses("Bills", 1, day(2030, 12, 31)).is_some(), "the folder's own");
}

#[test]
fn a_hold_stops_everything_whatever_the_period() {
    let f = fixture();
    let archive = f.three();
    archive.append(&[Event::Period { folder: None, years: Some(1) }, Event::Hold { on: true, reason: "Case 12".into() }]).unwrap();
    let records = Records::of(&archive.read().unwrap());
    assert_eq!(records.refuses("INBOX", 1, today()), Some(Refusal::Hold));
    assert!(records.expired(today()).is_empty());
    archive.append(&[Event::Hold { on: false, reason: String::new() }]).unwrap();
    assert_eq!(Records::of(&archive.read().unwrap()).refuses("INBOX", 1, today()), None);
}

#[test]
fn the_lock_stays_shut_when_the_records_are_damaged() {
    let f = fixture();
    f.three();
    assert!(Guard::load(&f.app, &f.root, "other@x.test").unwrap().refuses("INBOX", 1).is_none());
    for name in [META, LOG] {
        let path = f.root.join(DIR).join(&f.email).join(name);
        let text = fs::read(&path).unwrap();
        fs::remove_file(&path).unwrap();
        assert!(Guard::load(&f.app, &f.root, &f.email).is_err(), "{name}");
        fs::write(&path, text).unwrap();
    }
    assert!(Guard::load(&f.app, &f.root, &f.email).is_ok());
}

#[test]
fn a_moved_folder_takes_its_mail_and_period_along() {
    let f = fixture();
    let archive = f.three();
    archive.append(&[Event::Period { folder: Some("INBOX".into()), years: Some(20) }, Event::Moved { folder: "INBOX".into(), to: "INBOX (7)".into() }]).unwrap();
    fs::rename(f.root.join(&f.email).join("INBOX"), f.root.join(&f.email).join("INBOX (7)")).unwrap();
    assert!(f.check(false).ok());
    assert!(Records::of(&archive.read().unwrap()).refuses("INBOX (7)", 3, today()).is_some());
}

#[test]
fn a_password_encrypts_mail_and_log_and_every_proof_still_holds() {
    let f = fixture();
    let mut archive = f.three();
    let (code, before) = (seal::new_code(), archive.read().unwrap());
    archive.set_password("geheim", &code).unwrap();
    assert!(archive.set_password("again", &code).is_err());

    let lock = archive.mail_lock().unwrap().unwrap();
    for kept in Records::of(&before).kept.values() {
        let path = f.path("INBOX", kept.mail.uid);
        assert!(archive.encrypt_file(&lock, &kept.mail, &path).unwrap());
        assert!(!archive.encrypt_file(&lock, &Records::of(&archive.read().unwrap()).kept[&("INBOX".to_string(), kept.mail.uid)].mail, &path).unwrap());
    }
    let text = fs::read_to_string(f.log()).unwrap() + &fs::read_to_string(f.path("INBOX", 1)).unwrap();
    assert!(!text.contains("INBOX") && !text.contains("Rechnung"), "nothing readable");

    let report = check::run(&f.open(), Some(&code), |_, _| true).unwrap();
    assert!(report.ok(), "{report:?}");
    assert_eq!(report.unchanged, 3);
    assert!(f.check(true).ok(), "the first code still proves the first lines");
    let after = archive.read().unwrap();
    assert_eq!(before.lines.iter().map(|l| &l.hash).collect::<Vec<_>>(), after.lines[..before.lines.len()].iter().map(|l| &l.hash).collect::<Vec<_>>(), "the same history");

    // Another computer: nothing without the password, everything with it or with the code.
    for secret in ["geheim", &code] {
        fs::remove_dir_all(&f.app).unwrap();
        assert_eq!(f.open().read().err().unwrap(), E_LOCKED);
        assert_eq!(f.open().append(&[Event::RunStarted {}]).err().unwrap(), E_LOCKED);
        assert!(f.open().mail_lock().is_err());
        assert!(f.open().unlock("falsch").is_err());
        f.open().unlock(secret).unwrap();
        f.open().append(&[Event::RunStarted {}]).unwrap();
        assert!(check::run(&f.open(), None, |_, _| true).unwrap().ok());
    }
    f.open().change_password("geheim", "neu").unwrap();
    assert!(f.open().unlock("geheim").is_err());
    let key = f.open().unlock("neu").unwrap();
    assert_eq!(keys::unwrap(&fs::read(f.path("INBOX", 1)).unwrap(), &key).unwrap(), mail(1, 2019));
}

#[test]
fn a_new_code_for_an_encrypted_archive_replaces_the_old_one_and_needs_a_secret() {
    let f = fixture();
    let mut archive = f.three();
    let (old, new) = (seal::new_code(), seal::new_code());
    archive.set_password("geheim", &old).unwrap();
    assert_eq!(archive.new_code(&new, None).err().unwrap(), keys::E_PASSWORD);
    assert!(archive.new_code(&new, Some("falsch")).is_err());
    archive.new_code(&new, Some("geheim")).unwrap();
    assert!(archive.unlock(&new).is_ok() && archive.unlock("geheim").is_ok() && archive.unlock(&old).is_err());
}

/// A cut in the middle of encrypting leaves an archive that reads and can go on.
#[test]
fn encrypting_can_be_cut_anywhere() {
    let f = fixture();
    let mut archive = f.three();
    let plain = fs::read(f.log()).unwrap();
    let code = seal::new_code();
    archive.set_password("geheim", &code).unwrap();
    // The log still in the clear, though the archive has its keys.
    let hashes = parse(&plain, None).lines.len();
    fs::write(f.log(), &plain).unwrap();
    assert_eq!(f.open().read().unwrap().lines.len(), hashes);

    // The file was replaced, and the line that says so was not written.
    let kept = Records::of(&f.open().read().unwrap()).kept[&("INBOX".to_string(), 1)].clone();
    let lock = archive.mail_lock().unwrap().unwrap();
    fs::write(f.path("INBOX", 1), lock.wrap(&mail(1, 2019)).unwrap()).unwrap();
    assert!(!f.open().encrypt_file(&lock, &kept.mail, &f.path("INBOX", 1)).unwrap());
    let report = check::run(&f.open(), None, |_, _| true).unwrap();
    assert_eq!((report.unchanged, report.changed.len()), (3, 0));
}

#[test]
fn a_key_somebody_else_put_on_the_drive_is_not_used() {
    let f = fixture();
    let mut archive = f.three();
    archive.set_password("geheim", &seal::new_code()).unwrap();
    let mine = archive.meta.public_key.clone().unwrap();
    let other = keys::generate(&f.email, "x", "y").unwrap().public;
    edit(&f.root.join(DIR).join(&f.email).join(META), |t| t.replace(&serde_json::to_string(&mine).unwrap(), &serde_json::to_string(&other).unwrap()));
    assert_eq!(f.open().mail_lock().err().unwrap(), E_FILES);
}

#[test]
fn an_export_holds_the_chosen_mail_readable_and_tied_to_the_log() {
    let f = fixture();
    let mut archive = f.three();
    archive.set_password("geheim", &seal::new_code()).unwrap();
    let lock = archive.mail_lock().unwrap().unwrap();
    for uid in 1..=2 {
        let kept = Records::of(&archive.read().unwrap()).kept[&("INBOX".to_string(), uid)].clone();
        archive.encrypt_file(&lock, &kept.mail, &f.path("INBOX", uid)).unwrap();
    }
    let filter = Filter { from: Some("2020-01-01".into()), to: Some("2024-12-31".into()), words: "ANN rechnung".into(), ..Default::default() };
    assert_eq!(export::list(&archive, None, &filter, |_, _| true).err().unwrap(), E_LOCKED);
    let key = archive.unlock("geheim").unwrap();
    let rows = export::list(&archive, Some(&key), &filter, |_, _| true).unwrap();
    assert_eq!(rows.iter().map(|r| (r.uid, r.subject.as_str(), r.date.as_str())).collect::<Vec<_>>(), [(2, "Rechnung 2", "2024-07-05")]);
    assert!(export::list(&archive, Some(&key), &Filter { words: "nobody".into(), ..Default::default() }, |_, _| true).unwrap().is_empty());

    let dest = f.app.join("out.zip");
    assert_eq!(export::write(&archive, Some(&key), &[rows[0].line], &filter, "all good", &dest, |_, _| true).unwrap(), 1);
    let mut zip = zip::ZipArchive::new(fs::File::open(&dest).unwrap()).unwrap();
    let mut read = |name: &str| {
        let mut out = Vec::new();
        std::io::Read::read_to_end(&mut zip.by_name(name).unwrap(), &mut out).unwrap();
        out
    };
    let name = format!("mail/2024-07-05-{:07}.eml", rows[0].line);
    assert_eq!(read(&name), mail(2, 2024));
    let csv = String::from_utf8(read("list.csv")).unwrap();
    assert!(csv.contains(&sha256(&mail(2, 2024))) && csv.contains(&name), "{csv}");
    assert_eq!(read("check report.txt"), b"all good");
    assert!(matches!(&archive.read().unwrap().lines.last().unwrap().event, Event::Exported { mails: 1, .. }));
    assert_eq!(export::write(&archive, Some(&key), &[], &filter, "", &dest, |_, _| true).err().unwrap(), export::E_NOTHING);
}

/// A mail that was changed after it was archived must not go out as proof of anything.
#[test]
fn an_export_refuses_a_changed_mail() {
    let f = fixture();
    let archive = f.three();
    fs::write(f.path("INBOX", 1), b"Subject: other\r\n\r\n").unwrap();
    let dest = f.app.join("out.zip");
    assert_eq!(export::write(&archive, None, &[3], &Filter::default(), "", &dest, |_, _| true).err().unwrap(), check::E_CHANGED);
    assert!(!dest.exists() && !dest.with_extension("zip.part").exists());
}

// ── On the backup drive ──────────────────────────────────────────────────────

/// An account whose records the backup itself finds, as in the app.
fn on_drive() -> Fixture {
    let mut f = fixture();
    f.root = f.root.canonicalize().unwrap();
    f.app = drive::app_dir();
    f
}

fn put_plain(path: &Path, raw: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    drive::put(path, raw, crate::fsx::write_atomic).unwrap();
}

#[test]
fn what_a_backup_writes_is_logged_and_proved_with_and_without_a_password() {
    let f = on_drive();
    // Without records: the file and nothing else.
    put_plain(&f.path("INBOX", 1), &mail(1, 2019));
    assert!(!exists(&f.root, &f.email));

    f.create();
    assert!(drive::begin(&f.root, &f.email, |_, _| true).unwrap());
    put_plain(&f.path("INBOX", 2), &mail(2, 2020));
    put_plain(&f.path("Sent/2020", 7), &mail(7, 2020));
    drive::end(&f.root, &f.email, 2, 0, None).unwrap();
    let records = f.open().records().unwrap();
    let found = |folder: &str, uid| records.kept.get(&(folder.to_string(), uid)).map(|k| k.found);
    assert_eq!((found("INBOX", 1), found("INBOX", 2), found("Sent/2020", 7)), (Some(true), Some(false), Some(false)));
    assert!(records.settled && !records.run_open);
    assert!(f.check(true).ok());

    // A password: old mail is encrypted when the next run begins, new mail as it is written.
    let code = seal::new_code();
    f.open().set_password("geheim", &code).unwrap();
    drive::begin(&f.root, &f.email, |_, _| true).unwrap();
    put_plain(&f.path("INBOX", 3), &mail(3, 2021));
    drive::end(&f.root, &f.email, 1, 0, None).unwrap();
    for (folder, uid) in [("INBOX", 1), ("INBOX", 2), ("Sent/2020", 7), ("INBOX", 3)] {
        let path = f.path(folder, uid);
        let year = [2019, 2020, 2021].into_iter().find(|y| drive::mail_hash(&fs::read(&path).unwrap()) == sha256(&mail(uid, *y))).unwrap();
        assert!(drive::is_encrypted(&path) && drive::proves(&path, &mail(uid, year)), "{folder} {uid}");
        assert_eq!(drive::mail_size(&path, 1), Some(mail(uid, year).len() as u64));
        assert!(drive::open(fs::read(&path).unwrap()).is_none(), "nobody typed the password");
    }
    assert_eq!(drive::plain_left(&f.open()).unwrap(), 0);
    let report = check::run(&f.open(), Some(&code), |_, _| true).unwrap();
    assert!(report.ok(), "{report:?}");

    let archive = f.open();
    drive::keep_open(&archive, archive.unlock("geheim").unwrap());
    assert_eq!(drive::open(fs::read(f.path("INBOX", 3)).unwrap()).unwrap(), mail(3, 2021));

    // Half an encrypted file proves nothing, whatever its head says.
    let path = f.path("INBOX", 3);
    let whole = fs::read(&path).unwrap();
    fs::write(&path, &whole[..whole.len() - 40]).unwrap();
    assert!(!drive::proves(&path, &mail(3, 2021)));
    assert_ne!(drive::mail_size(&path, 1), Some(mail(3, 2021).len() as u64));
}

#[test]
fn a_backup_that_was_killed_is_made_good_by_the_next() {
    let f = on_drive();
    f.create();
    drive::begin(&f.root, &f.email, |_, _| true).unwrap();
    // Written, and the app was gone before the log heard of it.
    let path = f.path("INBOX", 4);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, mail(4, 2022)).unwrap();
    assert!(!f.check(false).ok());
    drive::begin(&f.root, &f.email, |_, _| true).unwrap();
    drive::end(&f.root, &f.email, 0, 0, None).unwrap();
    assert!(f.check(true).ok());
    assert!(f.open().records().unwrap().kept.contains_key(&("INBOX".to_string(), 4)));
}

#[test]
fn a_mail_copied_outside_a_run_is_in_the_log_at_once() {
    let f = on_drive();
    f.create();
    put_plain(&f.path("INBOX", 1), &mail(1, 2026));
    let report = f.check(false);
    assert!(report.ok(), "{report:?}");
}

#[test]
fn a_copy_outside_a_run_that_was_killed_is_made_good_by_the_next_run() {
    let f = on_drive();
    let archive = f.create();
    drive::settle(&f.root, &f.email, |_, _| true).unwrap();
    assert!(archive.records().unwrap().settled);
    put_plain(&f.path("INBOX", 1), &mail(1, 2026));
    // The next one was written, and the app was gone before the log heard of it.
    f.put("INBOX", 2, &mail(2, 2026));
    drive::begin(&f.root, &f.email, |_, _| true).unwrap();
    drive::end(&f.root, &f.email, 0, 0, None).unwrap();
    assert!(f.check(false).ok());

    // Nothing was written since: a file somebody slips in stays a stranger.
    f.put("INBOX", 3, b"slipped in");
    drive::begin(&f.root, &f.email, |_, _| true).unwrap();
    drive::end(&f.root, &f.email, 0, 0, None).unwrap();
    assert_eq!(f.check(false).unknown.len(), 1);
}

#[test]
fn a_damaged_copy_is_written_again_and_any_other_mail_is_set_aside() {
    let f = on_drive();
    f.create();
    let path = f.path("INBOX", 5);
    put_plain(&path, &mail(5, 2023));
    fs::write(&path, b"half").unwrap();
    drive::put_again(&path, &path, &mail(5, 2023)).unwrap();
    drive::flush().unwrap();
    assert_eq!(fs::read(&path).unwrap(), mail(5, 2023));
    assert!(f.check(true).ok());
    assert!(f.open().read().unwrap().lines.iter().any(|l| matches!(&l.event, Event::Repaired { old, .. } if *old == sha256(b"half"))));

    // The server now says something else under this number: both are kept.
    drive::put_again(&path, &path, &mail(6, 2024)).unwrap();
    drive::flush().unwrap();
    let kept = f.open().records().unwrap();
    assert_eq!(kept.kept[&("INBOX/orphaned".to_string(), 5)].mail.sha256, sha256(&mail(5, 2023)));
    assert_eq!(kept.kept[&("INBOX".to_string(), 5)].mail.sha256, sha256(&mail(6, 2024)));
    let report = f.check(true);
    assert!(report.ok(), "{report:?}");
}

#[test]
fn the_log_follows_every_rename() {
    let f = on_drive();
    let archive = f.create();
    for (folder, uid) in [("Work", 1), ("Work/2020", 2), ("Workshop", 3)] {
        put_plain(&f.path(folder, uid), &mail(uid, 2020));
    }
    let to = f.path("Work", 9);
    fs::rename(f.path("Work", 1), &to).unwrap();
    drive::renamed(&f.path("Work", 1), &to).unwrap();
    let base = f.root.join(&f.email);
    fs::rename(base.join("Work"), base.join("Job")).unwrap();
    drive::folder_moved(&base.join("Work"), &base.join("Job")).unwrap();
    let mut held: Vec<_> = archive.records().unwrap().kept.keys().cloned().collect();
    held.sort();
    assert_eq!(held, [("Job", 9), ("Job/2020", 2), ("Workshop", 3)].map(|(f, u)| (f.to_string(), u)));
    assert!(f.check(true).ok());

    // Renamed with nobody telling: the next look finds the same mail under the new name.
    fs::rename(f.path("Workshop", 3), f.path("Workshop", 4)).unwrap();
    drive::settle(&f.root, &f.email, |_, _| true).unwrap();
    let report = f.check(true);
    assert!(report.ok(), "{report:?}");
}

#[test]
fn the_lock_answers_every_deletion_and_writes_it_down() {
    let f = on_drive();
    let archive = f.create();
    put_plain(&f.path("INBOX", 1), &mail(1, 2010));
    let this_year = today().year();
    put_plain(&f.path("INBOX", 2), &mail(2, this_year));
    let may = |uids: &[u32], never| {
        let mut may: Vec<u32> = drive::may_delete(&f.root, &f.email, "INBOX", uids, never).unwrap().into_iter().collect();
        may.sort();
        may
    };
    drive::flush().unwrap();
    archive.append(&[Event::Period { folder: None, years: Some(5) }]).unwrap();
    assert_eq!(may(&[2, 99], false), [99], "a mail the archive does not know is not its business");
    assert_eq!(may(&[1], true), Vec::<u32>::new(), "archive mode keeps everything");
    assert_eq!(may(&[1, 2], false), [1]);
    let refused = archive.read().unwrap().lines.iter().filter(|l| matches!(l.event, Event::Refused { .. })).count();
    assert_eq!(refused, 3);
    fs::write(f.root.join(DIR).join(&f.email).join(META), b"{").unwrap();
    assert_eq!(drive::may_delete(&f.root, &f.email, "INBOX", &[2], false).unwrap_err(), E_FILES);
}
