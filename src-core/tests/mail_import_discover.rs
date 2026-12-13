//! Finding Outlook data files and Thunderbird profiles under given base
//! directories (the daemon passes this machine's; tests pass temp ones).

use std::path::Path;

use mailvault_core::mail_import::discover::{discover, thunderbird_roots, DiscoverBase};
use mailvault_core::mail_import::SourceKind;

fn touch(path: &Path, bytes: &[u8]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

#[test]
fn every_platform_root_is_listed() {
    let base = DiscoverBase {
        home: Some("/h".into()),
        local_app_data: Some("/l".into()),
        app_data: Some("/a".into()),
        user_profile: Some("/u".into()),
    };
    let roots = thunderbird_roots(&base);
    for expected in ["/h/Library/Thunderbird/Profiles", "/a/Thunderbird/Profiles", "/h/.thunderbird", "/h/snap/thunderbird/common/.thunderbird"] {
        assert!(roots.iter().any(|r| r == Path::new(expected)), "{expected} in {roots:?}");
    }
    assert!(thunderbird_roots(&DiscoverBase::default()).is_empty());
}

#[test]
fn existing_stores_are_found_and_nothing_else() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let local = dir.path().join("local");
    let profile_dir = dir.path().join("profile");
    touch(&local.join("Microsoft/Outlook/ann@example.test.ost"), b"!BDN");
    touch(&local.join("Microsoft/Outlook/archive.pst"), b"!BDN");
    touch(&local.join("Microsoft/Outlook/notes.txt"), b"x");
    touch(&profile_dir.join("Documents/Outlook Files/Old mail.PST"), b"!BDN");
    touch(&home.join("Library/Thunderbird/Profiles/abcd.default-release/prefs.js"), b"//");
    std::fs::create_dir_all(home.join("Library/Thunderbird/Profiles/Crash Reports")).unwrap();
    std::fs::create_dir_all(home.join(".thunderbird/wxyz.default/ImapMail")).unwrap();
    let base = DiscoverBase { home: Some(home.clone()), local_app_data: Some(local.clone()), app_data: None, user_profile: Some(profile_dir.clone()) };

    let mut found: Vec<(String, SourceKind, String)> = discover(&base)
        .into_iter()
        .map(|c| (c.path.strip_prefix(dir.path()).unwrap().to_string_lossy().replace('\\', "/"), c.kind, c.label))
        .collect();
    found.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        found,
        vec![
            ("home/.thunderbird/wxyz.default".into(), SourceKind::ThunderbirdProfile, "wxyz.default".into()),
            ("home/Library/Thunderbird/Profiles/abcd.default-release".into(), SourceKind::ThunderbirdProfile, "abcd.default-release".into()),
            ("local/Microsoft/Outlook/ann@example.test.ost".into(), SourceKind::Ost, "ann@example.test.ost".into()),
            ("local/Microsoft/Outlook/archive.pst".into(), SourceKind::Pst, "archive.pst".into()),
            ("profile/Documents/Outlook Files/Old mail.PST".into(), SourceKind::Pst, "Old mail.PST".into()),
        ]
    );
}
