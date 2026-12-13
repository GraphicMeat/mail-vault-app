//! `mail_import::detect` (format by content, never by extension) and the
//! code page decoding the PST reader uses for ANSI strings.

use std::path::{Path, PathBuf};

use mailvault_core::mail_import::{decode_codepage, detect, SourceKind, E_MAIL_IMPORT_UNKNOWN_FORMAT};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mail_import").join(name)
}

#[test]
fn a_unicode_pst_is_a_pst() {
    assert_eq!(detect(&fixture("workshop.pst")).ok(), Some(SourceKind::Pst));
    assert_eq!(detect(&fixture("empty.pst")).ok(), Some(SourceKind::Pst));
}

#[test]
fn the_ost_client_magic_makes_an_ost_whatever_the_name() {
    let dir = tempfile::tempdir().unwrap();
    let mut bytes = std::fs::read(fixture("empty.pst")).unwrap();
    // wMagicClient at offset 8: "SM" for a PST, "SO" for an OST.
    bytes[8..10].copy_from_slice(b"SO");
    let renamed = dir.path().join("mail.pst");
    std::fs::write(&renamed, &bytes).unwrap();
    assert_eq!(detect(&renamed).ok(), Some(SourceKind::Ost));
}

#[test]
fn an_olm_archive_is_an_olm_and_a_plain_zip_is_not() {
    assert_eq!(detect(&fixture("officeimo-native.olm")).ok(), Some(SourceKind::Olm));

    let dir = tempfile::tempdir().unwrap();
    let zip_path = dir.path().join("photos.olm");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&zip_path).unwrap());
    zip.start_file("photo.jpg", zip::write::SimpleFileOptions::default()).unwrap();
    std::io::Write::write_all(&mut zip, b"not mail").unwrap();
    zip.finish().unwrap();
    let err = detect(&zip_path).unwrap_err();
    assert!(err.starts_with(E_MAIL_IMPORT_UNKNOWN_FORMAT), "{err}");
}

#[test]
fn thunderbird_profiles_and_folder_stores_are_told_apart() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("abcd.default-release");
    std::fs::create_dir_all(profile.join("Mail/Local Folders")).unwrap();
    std::fs::write(profile.join("prefs.js"), "// prefs\n").unwrap();
    assert_eq!(detect(&profile).ok(), Some(SourceKind::ThunderbirdProfile));

    let without_prefs = dir.path().join("copied-profile");
    std::fs::create_dir_all(without_prefs.join("ImapMail/imap.example.test")).unwrap();
    assert_eq!(detect(&without_prefs).ok(), Some(SourceKind::ThunderbirdProfile));

    let store = profile.join("Mail/Local Folders");
    std::fs::write(store.join("Inbox"), b"From - Mon Jan  1 00:00:00 2024\r\nSubject: a\r\n\r\nb\r\n").unwrap();
    std::fs::write(store.join("Inbox.msf"), b"// mork").unwrap();
    assert_eq!(detect(&store).ok(), Some(SourceKind::ThunderbirdFolder));
}

#[test]
fn anything_else_is_an_unknown_format() {
    let dir = tempfile::tempdir().unwrap();
    let text = dir.path().join("notes.pst");
    std::fs::write(&text, b"just some text, not a store").unwrap();
    let err = detect(&text).unwrap_err();
    assert!(err.starts_with(E_MAIL_IMPORT_UNKNOWN_FORMAT), "{err}");
    assert!(err.contains("notes.pst"), "the error names the file: {err}");

    let empty_dir = dir.path().join("empty");
    std::fs::create_dir_all(&empty_dir).unwrap();
    let err = detect(&empty_dir).unwrap_err();
    assert!(err.starts_with(E_MAIL_IMPORT_UNKNOWN_FORMAT), "{err}");
}

#[test]
fn ansi_strings_decode_in_their_code_page() {
    assert_eq!(decode_codepage(b"caf\xe9\0", None), "café", "windows-1252 fallback, trailing NUL dropped");
    assert_eq!(decode_codepage(b"caf\xe9", Some(1252)), "café");
    assert_eq!(decode_codepage(b"\xb9\xe6", Some(1250)), "ąć");
    assert_eq!(decode_codepage(b"\xd6\xfc", Some(1251)), "Ць");
    assert_eq!(decode_codepage("日本".as_bytes(), Some(65001)), "日本");
    assert_eq!(decode_codepage(b"\x93\xfa\x96\x7b", Some(932)), "日本");
    assert_eq!(decode_codepage(b"caf\xe9", Some(12345)), "café", "an unknown code page falls back to windows-1252");
}
