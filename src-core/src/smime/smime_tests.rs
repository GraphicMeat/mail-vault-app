//! Fixtures: `tests/fixtures/smime/make.sh` (OpenSSL), so what is read here is not only what this
//! module writes itself.
use super::*;

pub(super) const NOW: i64 = 1_830_000_000; // 2027-12-28, inside every fixture's validity.

macro_rules! fixture {
    ($name:literal) => {
        include_bytes!(concat!("../../tests/fixtures/smime/", $name))
    };
}

pub(super) fn bob() -> StoredIdentity {
    import_p12(fixture!("bob.p12"), "secret").unwrap().remove(0)
}

pub(super) fn ann() -> StoredIdentity {
    import_p12(fixture!("ann.p12"), "").unwrap().remove(0)
}

fn eve() -> StoredIdentity {
    import_p12(fixture!("eve-ec.p12"), "secret").unwrap().remove(0)
}

pub(super) fn kim() -> StoredIdentity {
    import_p12(fixture!("kim-ec384.p12"), "secret").unwrap().remove(0)
}

/// `verify` with the test root as the only known issuer.
fn verify_as_known(raw: &[u8], now: i64) -> Option<Signature> {
    let (content, blob) = match kind(raw)? {
        Kind::SignedOpaque => (None, blob(raw)?),
        _ => detached(raw).map(|(c, b)| (Some(c), b))?,
    };
    let signed = signed_content(&blob)?;
    let content = content.or(signed.content.as_deref())?;
    check(&signed, content, &from_address(raw), now, &anchors(&[fixture!("root.der")]), Vec::new)
}

pub(super) fn text_of(raw: &[u8]) -> String {
    let mail = crate::vault_eml::parse_eml_bytes(raw, 1, vec![]).unwrap();
    mail.html.or(mail.text).unwrap_or_default()
}

fn state(s: &Signature) -> (&'static str, Option<&'static str>) {
    (s.state, s.reason)
}

#[test]
fn a_p12_gives_the_key_and_its_chain() {
    for file in [&fixture!("bob.p12")[..], &fixture!("bob-old.p12")[..]] {
        let ids = import_p12(file, "secret").unwrap();
        assert_eq!(ids.len(), 1);
        assert_eq!(ids[0].certs.len(), 3, "own, issuer, root");
        let info = ids[0].info().unwrap();
        assert_eq!((info.name.as_str(), info.issuer.as_str()), ("Bob Example", "TEST ONLY Mail Issuer"));
        assert_eq!(info.emails, ["bob@x.test", "robert@x.test"]);
        assert!(info.can_sign && info.can_encrypt && info.not_after > NOW);
        assert_eq!(info.fingerprint.len(), 64);
    }
}

#[test]
fn a_refused_file_says_why_with_fixed_text() {
    let why = |file: &[u8], password: &str| import_p12(file, password).err().unwrap();
    assert_eq!(why(fixture!("bob.p12"), "wrong"), E_PASSWORD);
    assert_eq!(why(fixture!("bob-old.p12"), "wrong"), E_PASSWORD);
    assert_eq!(why(fixture!("big-ec521.p12"), "secret"), E_KEY_TYPE);
    assert_eq!(why(b"hello", ""), E_NOT_A_CERT);
    assert_eq!(why(fixture!("root.der"), ""), E_NOT_A_CERT);
}

#[test]
fn somebody_elses_certificate_reads_from_pem_der_and_a_signed_mail() {
    let cert = import_cert(fixture!("ann.cer")).unwrap();
    assert_eq!(cert_info(&cert).unwrap().emails, ["ann@x.test"]);
    assert_eq!(import_cert(&cert).unwrap(), cert);
    assert_eq!(import_cert(&detached(fixture!("signed.eml")).unwrap().1).unwrap(), cert, "a .p7b: the certificates of a signature");
    assert_eq!(import_cert(b"hello").unwrap_err(), E_NOT_A_CERT);
    assert_eq!(import_cert(fixture!("root.der")).unwrap_err(), E_NO_EMAIL);
}

#[test]
fn every_common_cipher_decrypts() {
    let ids = [ann(), bob()];
    for (name, raw) in [
        ("cbc", &fixture!("enc-cbc.eml")[..]),
        ("3des", fixture!("enc-3des.eml")),
        ("gcm", fixture!("enc-gcm.eml")),
        ("oaep", fixture!("enc-oaep.eml")),
    ] {
        assert!(is_encrypted(raw), "{name}");
        let out = decrypt(raw, &ids).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(text_of(&out).contains("<b>4242</b>"), "{name}");
        let mail = crate::vault_eml::parse_eml_bytes(&out, 1, vec![]).unwrap();
        assert_eq!(mail.subject, format!("enc-{name}"));
        assert!(!out.windows(10).any(|w| w == b"pkcs7-mime"), "{name}: the ciphertext's headers are gone");
    }
}

#[test]
fn without_the_right_certificate_the_message_stays_locked() {
    assert_eq!(decrypt(fixture!("enc-cbc.eml"), &[]).unwrap_err(), E_NO_KEY);
    assert_eq!(decrypt(fixture!("enc-cbc.eml"), &[ann()]).unwrap_err(), E_NO_KEY);
    assert_eq!(decrypt(b"Subject: x\r\n\r\nhi\r\n", &[bob()]).unwrap_err(), E_NOT_ENCRYPTED);
}

#[test]
fn a_message_that_was_tampered_with_never_panics() {
    let id = [bob(), eve()];
    for raw in [&fixture!("enc-cbc.eml")[..], fixture!("enc-gcm.eml"), fixture!("signed.eml"), fixture!("signed-opaque.eml"), fixture!("enc-ec.eml")] {
        for at in (0..raw.len()).step_by(97) {
            let mut cut = raw.to_vec();
            cut[at] ^= 0x15;
            let _ = decrypt(&cut, &id);
            let _ = verify(&cut, NOW, Vec::new);
            let _ = unwrap_signed(cut);
            let _ = verify(&raw[..at], NOW, Vec::new);
        }
    }
}

#[test]
fn the_decrypted_copy_is_served_for_its_original_only() {
    let raw = fixture!("enc-cbc.eml").to_vec();
    let tmp = tempfile::tempdir().unwrap();
    let cur = crate::vault_files::cur_path(tmp.path(), "acct", "INBOX");
    assert_eq!(crate::pgp::readable(&cur, 5, raw.clone()), raw);
    let out = decrypt(&raw, &[bob()]).unwrap();
    crate::pgp::write_copy(&cur, 5, &out).unwrap();
    assert_eq!(crate::pgp::readable(&cur, 5, raw), out);
    let other = fixture!("enc-3des.eml").to_vec();
    assert_eq!(crate::pgp::readable(&cur, 5, other.clone()), other);
}

#[test]
fn an_opaque_signed_message_reads_without_any_key() {
    let raw = fixture!("signed-opaque.eml").to_vec();
    assert_eq!(kind(&raw), Some(Kind::SignedOpaque));
    let out = crate::pgp::readable(std::path::Path::new("/nowhere/cur"), 1, raw);
    assert!(text_of(&out).contains("4242"));
    let untyped = String::from_utf8(fixture!("signed-opaque.eml").to_vec()).unwrap().replace(" smime-type=signed-data;", "");
    assert_eq!(kind(untyped.as_bytes()), Some(Kind::SignedOpaque), "told by its content");
}

#[test]
fn a_good_signature_from_a_known_issuer_is_valid() {
    for (name, raw) in [
        ("detached", &fixture!("signed.eml")[..]),
        ("opaque", fixture!("signed-opaque.eml")),
        ("pss", fixture!("signed-pss.eml")),
    ] {
        let s = verify_as_known(raw, NOW).unwrap_or_else(|| panic!("{name}"));
        assert_eq!(state(&s), ("valid", None), "{name}");
        assert_eq!((s.name.as_str(), s.email.as_str(), s.issuer.as_str()), ("Ann Example", "ann@x.test", "TEST ONLY Mail Issuer"));
        assert!(s.signed_at.is_some_and(|t| t > 1_700_000_000));
        assert_eq!(s.cert.unwrap(), import_cert(fixture!("ann.cer")).unwrap());
    }
}

#[test]
fn what_is_missing_from_a_signature_is_named() {
    assert_eq!(state(&verify(fixture!("signed.eml"), NOW, Vec::new).unwrap()), ("unverified", Some("issuer")), "nobody knows the test root");
    let other = verify_as_known(fixture!("signed-by-other.eml"), NOW).unwrap();
    assert_eq!(state(&other), ("unverified", Some("address")));
    assert_eq!(other.email, "bob@x.test", "the address it does vouch for");
    assert_eq!(state(&verify_as_known(fixture!("signed-sha1.eml"), NOW).unwrap()), ("unverified", Some("unsupported")));
    assert_eq!(state(&verify_as_known(fixture!("signed-pss-salt.eml"), NOW).unwrap()), ("unverified", Some("unsupported")));
    let twice = [b"From: eve@x.test\r\n", &fixture!("signed.eml")[..]].concat();
    assert_eq!(state(&verify_as_known(&twice, NOW).unwrap()), ("unverified", Some("address")), "two From headers");
    // Signed before the certificate was valid.
    assert_eq!(state(&verify_as_known(&seal(&built(), Some(&ann()), &[], 1_000_000_000).unwrap(), NOW).unwrap()), ("unverified", Some("expired")));
}

#[test]
fn an_elliptic_curve_signature_is_checked() {
    for (raw, name) in [(&fixture!("signed-ec.eml")[..], "Eve Example"), (fixture!("signed-ec384.eml"), "Kim Example")] {
        let s = verify_as_known(raw, NOW).unwrap();
        assert!(matches!(state(&s), ("valid", None) | ("unverified", Some("address"))), "{name}: {s:?}");
        assert_eq!(s.name, name);
    }
}

#[test]
fn an_elliptic_curve_certificate_is_imported_and_can_encrypt() {
    for id in [eve(), kim()] {
        assert_eq!(id.certs.len(), 3);
        let info = id.info().unwrap();
        assert!(info.can_sign && info.can_encrypt, "key agreement is how these encrypt: {info:?}");
    }
}

#[test]
fn mail_encrypted_to_an_elliptic_curve_certificate_decrypts() {
    let ids = [ann(), eve(), kim()];
    for (name, raw) in [
        ("sha1 kdf", &fixture!("enc-ec.eml")[..]),
        ("sha256 kdf, by key identifier", fixture!("enc-ec-sha256.eml")),
        ("p-384", fixture!("enc-ec384.eml")),
    ] {
        let out = decrypt(raw, &ids).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(text_of(&out).contains("4242"), "{name}");
        assert_eq!(decrypt(raw, &[ann()]).unwrap_err(), E_NO_KEY, "{name}");
    }
}

#[test]
fn a_changed_message_is_invalid() {
    let text = String::from_utf8(fixture!("signed.eml").to_vec()).unwrap();
    let changed = text.replace("4242", "4243");
    assert_eq!(state(&verify_as_known(changed.as_bytes(), NOW).unwrap()), ("invalid", Some("changed")));
    let stored_with_bare_line_feeds = text.replace("\r\n", "\n");
    assert_eq!(state(&verify_as_known(stored_with_bare_line_feeds.as_bytes(), NOW).unwrap()), ("valid", None));
    let cut = text.split("Content-Type: application/pkcs7-signature").next().unwrap();
    assert_eq!(state(&verify(cut.as_bytes(), NOW, Vec::new).unwrap()), ("invalid", Some("damaged")));
}

#[test]
fn a_signature_inside_an_encrypted_message_is_checked_on_the_copy() {
    let raw = fixture!("signed-enc.eml");
    assert!(verify(raw, NOW, Vec::new).is_none());
    let out = decrypt(raw, &[bob()]).unwrap();
    assert_eq!(state(&verify_as_known(&out, NOW).unwrap()), ("valid", None));
    assert!(text_of(&out).contains("4242"));
}

#[test]
fn plain_mail_and_a_forwarded_signature_are_not_smime() {
    for raw in [
        &b"Subject: x\r\n\r\napplication/pkcs7-mime\r\n"[..],
        b"Content-Type: multipart/signed; protocol=\"application/pgp-signature\"; boundary=b\r\n\r\n",
        b"Content-Type: application/pkcs7-mime; smime-type=certs-only; name=smime.p7c\r\n\r\n",
    ] {
        assert_eq!(kind(raw), None);
    }
    let wrapped = [b"Content-Type: multipart/mixed; boundary=out\r\n\r\n--out\r\n", &fixture!("enc-cbc.eml")[..], b"\r\n--out--\r\n"].concat();
    assert_eq!(kind(&wrapped), None, "ciphertext inside somebody else's message is never opened");
}

#[test]
fn rsa_and_elliptic_curve_recipients_read_the_same_message() {
    let to = [bob().cert().unwrap(), eve().cert().unwrap(), kim().cert().unwrap()];
    for signer in [eve(), kim()] {
        let out = seal(&built(), Some(&signer), &to, NOW).unwrap();
        for id in [bob(), eve(), kim()] {
            let open = decrypt(&out, &[id]).unwrap();
            assert_eq!(text_of(&open).trim(), "Meet at noon.");
            let signature = verify_as_known(&open, NOW).unwrap();
            assert_ne!(signature.state, "invalid", "{signature:?}");
            assert_eq!(signature.signed_at, Some(NOW));
        }
    }
}

/// What `smtp::build_mime` hands over.
pub(super) fn built() -> Vec<u8> {
    b"From: Ann <ann@x.test>\r\nTo: bob@x.test\r\nSubject: Plan\r\nMessage-ID: <p@x.test>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain;\r\n charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nMeet at noon.\r\n".to_vec()
}

#[test]
fn a_sealed_message_opens_and_verifies_for_each_recipient() {
    let to = [bob().cert().unwrap(), ann().cert().unwrap()];
    for (sign, encrypt) in [(true, false), (false, true), (true, true)] {
        let out = seal(&built(), sign.then(ann).as_ref(), if encrypt { &to } else { &[] }, NOW).unwrap();
        let text = String::from_utf8(out.clone()).unwrap();
        assert!(text.starts_with("From: Ann <ann@x.test>\r\nTo: bob@x.test\r\nSubject: Plan\r\nMessage-ID: <p@x.test>\r\nMIME-Version: 1.0\r\nContent-Type: "), "{text}");
        assert_eq!(text.contains("Meet at noon"), !encrypt);
        assert!(text.lines().all(|l| l.len() < 998));
        for id in [ann(), bob()] {
            let open = if encrypt { decrypt(&out, &[id]).unwrap() } else { out.clone() };
            assert_eq!(text_of(&open).trim(), "Meet at noon.");
            assert_eq!(verify_as_known(&open, NOW).map(|s| (s.state, s.signed_at)), sign.then_some(("valid", Some(NOW))));
        }
    }
}

#[test]
fn the_built_in_issuers_load() {
    assert!(roots().len() >= 90, "{}", roots().len());
}
