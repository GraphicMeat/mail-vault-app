//! Timestamps from outside (RFC 3161). A service signs a hash of the log's newest line with the
//! time, so from then on nobody can write the lines up to it again, the owner of the computer
//! included. Only that hash leaves the computer. Off until the user turns it on.

use crate::smime::asn1::{read, tlv, INTEGER, OCTETS, OID, SEQUENCE};

/// DigiCert's public timestamp service. Plain http on purpose: the answer is signed, and this is
/// the address the service publishes.
pub const SERVICE: &str = "http://timestamp.digicert.com";
pub const CONTENT_TYPE: &str = "application/timestamp-query";
pub const E_STAMP: &str = "E_RECORDS_STAMP: The timestamp service gave no usable answer";

const SHA256_OID: &[u8] = &[0x60, 0x86, 0x48, 1, 0x65, 3, 4, 2, 1];

fn bytes(hash: &str) -> Option<Vec<u8>> {
    (hash.len() == 64).then_some(())?;
    (0..64).step_by(2).map(|i| u8::from_str_radix(hash.get(i..i + 2)?, 16).ok()).collect()
}

/// The question to send for a line's hash.
pub fn request(hash: &str) -> Option<Vec<u8>> {
    let algorithm = tlv(SEQUENCE, &[&tlv(OID, &[SHA256_OID]), &[0x05, 0x00]]);
    let imprint = tlv(SEQUENCE, &[&algorithm, &tlv(OCTETS, &[&bytes(hash)?])]);
    // Version 1, and "send your certificate" so the token can be checked years from now.
    Some(tlv(SEQUENCE, &[&tlv(INTEGER, &[&[1]]), &imprint, &[0x01, 0x01, 0xff]]))
}

/// The token in the service's answer, once it proves to be about `hash`.
pub fn token(answer: &[u8], hash: &str, now: i64) -> Result<Vec<u8>, String> {
    let token = || -> Option<Vec<u8>> {
        let parts = read(answer)?.0.children()?;
        let status = parts.first()?.children()?.first()?.body;
        // 0: granted, 1: granted with changes.
        matches!(status, [0] | [1]).then(|| parts.get(1).map(|t| t.raw.to_vec()))?
    };
    let token = token().ok_or(E_STAMP)?;
    match verify(&token, hash, now) {
        Some(stamp) if stamp.good => Ok(token),
        _ => Err(E_STAMP.into()),
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Stamp {
    /// When the service signed, Unix seconds.
    pub at: i64,
    pub by: String,
    /// The signature is right and is about this hash.
    pub good: bool,
    /// The service's certificate comes from an issuer MailVault knows.
    pub known: bool,
}

/// `None`: not a timestamp token at all.
pub fn verify(token: &[u8], hash: &str, now: i64) -> Option<Stamp> {
    let (content, _) = crate::smime::verify_stamp(token, now)?;
    let info = read(&content)?.0.children()?;
    let imprint = info.get(2)?.children()?;
    let algorithm = imprint.first()?.children()?;
    let at = std::str::from_utf8(info.get(4)?.body).ok()?.trim_end_matches('Z').split('.').next()?.to_string();
    let at = chrono::NaiveDateTime::parse_from_str(&at, "%Y%m%d%H%M%S").ok()?.and_utc().timestamp();
    let about = algorithm.first()?.body == SHA256_OID && Some(imprint.get(1)?.body.to_vec()) == bytes(hash);
    // The certificate is judged at the time of the stamp: it expires long before the archive does.
    let (_, signature) = crate::smime::verify_stamp(token, at)?;
    let right = matches!((signature.state, signature.reason), ("valid", _) | ("unverified", Some("issuer" | "expired")));
    Some(Stamp { at, by: signature.name, good: right && about && at <= now + 86_400, known: signature.state == "valid" })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn openssl(dir: &std::path::Path, args: &[&str]) {
        let out = Command::new("openssl").args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// A timestamp service made with OpenSSL answers the request this module writes.
    #[test]
    fn a_services_answer_is_checked_against_the_line_it_is_about() {
        if Command::new("openssl").arg("version").output().is_err() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::write(dir.join("serial"), "01").unwrap();
        std::fs::write(
            dir.join("ts.cnf"),
            "[tsa]\ndefault_tsa=t\n[t]\nserial=serial\nsigner_digest=sha256\ndefault_policy=1.2.3.4\ndigests=sha256\nordering=yes\ness_cert_id_alg=sha256\n\
             [req]\ndistinguished_name=dn\n[dn]\n[ext]\nextendedKeyUsage=critical,timeStamping\nkeyUsage=critical,digitalSignature\n",
        )
        .unwrap();
        openssl(dir, &["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem", "-days", "2", "-subj", "/CN=Test Stamps", "-config", "ts.cnf", "-extensions", "ext"]);
        let hash = super::super::seal::sha256(b"line");
        std::fs::write(dir.join("q.tsq"), request(&hash).unwrap()).unwrap();
        openssl(dir, &["ts", "-reply", "-config", "ts.cnf", "-queryfile", "q.tsq", "-signer", "cert.pem", "-inkey", "key.pem", "-out", "a.tsr"]);
        let answer = std::fs::read(dir.join("a.tsr")).unwrap();
        let now = crate::clock::now_secs();

        let token = token(&answer, &hash, now).unwrap();
        let stamp = verify(&token, &hash, now).unwrap();
        assert!(stamp.good && !stamp.known, "{stamp:?}");
        assert_eq!(stamp.by, "Test Stamps");
        assert!((stamp.at - now).abs() < 120);

        let other = super::super::seal::sha256(b"another line");
        assert!(!verify(&token, &other, now).unwrap().good, "about another line");
        assert!(super::token(&answer, &other, now).is_err());
        let mut forged = token.clone();
        let end = forged.len() - 1;
        forged[end] ^= 1;
        assert!(!verify(&forged, &hash, now).is_some_and(|s| s.good), "a changed signature");
        assert!(super::token(b"<html>", &hash, now).is_err());
    }
}
