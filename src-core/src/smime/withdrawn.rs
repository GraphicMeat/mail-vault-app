//! Whether an issuer took a certificate back (a lost key, somebody who left): its list of withdrawn
//! certificates (CRL, RFC 5280, 5), from the address the certificate names. Only when the user turned
//! it on ([`super::prefs`]): the issuer sees that somebody here reads mail from its people. A list
//! covers all of them, so unlike OCSP it does not say whose.
//!
//! shortcut: lists over http(s) that the issuer signs itself; LDAP addresses, lists somebody else signs
//! and OCSP answer `unknown`. Add OCSP if an issuer people use offers nothing else.

use super::asn1::read;
use super::{ec, roots, Sha256};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::Serialize;
use sha2_11::Digest;
use std::path::{Path, PathBuf};
use std::time::Duration;
use x509_parser::prelude::*;

const CACHE_DIR: &str = "smime-lists";
/// A list is asked for again after a day, however long it says it lasts.
const FRESH: Duration = Duration::from_secs(24 * 60 * 60);
const FORGET: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const TIMEOUT: Duration = Duration::from_secs(20);
const MAX_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Answer {
    /// The user did not ask for it.
    Off,
    Good,
    /// The signer's certificate, or one that issued it. `at`: Unix seconds.
    Withdrawn { at: i64 },
    /// No list could be had, or not one the issuer vouches for.
    Unknown,
}

/// `chain`: a [`super::Signature`]'s, DER in base64. `fetch` reads a URL. Blocking.
pub fn check(dir: &Path, chain: &[String], now: i64, fetch: impl Fn(&str) -> Result<Vec<u8>, String>) -> Answer {
    if !super::prefs::load(dir).check_withdrawn {
        return Answer::Off;
    }
    let chain: Vec<Vec<u8>> = chain.iter().filter_map(|c| B64.decode(c).ok()).collect();
    let trusted: Vec<Vec<u8>> = super::issuers::load(dir).unwrap_or_default().iter().filter_map(|t| B64.decode(&t.cert).ok()).collect();
    let mut answer = if chain.is_empty() { Answer::Unknown } else { Answer::Good };
    for cert in &chain {
        match one(dir, cert, &[&chain[..], &trusted].concat(), now, &fetch) {
            Answer::Good => {}
            Answer::Unknown => answer = Answer::Unknown,
            withdrawn => return withdrawn,
        }
    }
    answer
}

fn one(dir: &Path, cert: &[u8], known: &[Vec<u8>], now: i64, fetch: &impl Fn(&str) -> Result<Vec<u8>, String>) -> Answer {
    let Ok((_, cert)) = X509Certificate::from_der(cert) else { return Answer::Unknown };
    if cert.subject().as_raw() == cert.issuer().as_raw() {
        // Nobody else could take it back.
        return Answer::Good;
    }
    let keys = keys_of(cert.issuer().as_raw(), known);
    for url in addresses(&cert) {
        let kept = cache_file(dir, &url);
        let age = std::fs::metadata(&kept).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
        let cached = std::fs::read(&kept).ok();
        if let (Some(list), true) = (&cached, age.is_some_and(|a| a < FRESH)) {
            if let Some(answer) = look_up(list, &cert, &keys, now) {
                return answer;
            }
        }
        match fetch(&url) {
            Ok(list) => {
                if let Some(answer) = look_up(&list, &cert, &keys, now) {
                    keep(dir, &kept, &list);
                    return answer;
                }
            }
            Err(e) => tracing::debug!("[smime] withdrawn certificates not read: {e}"),
        }
        // An older list that still counts says more than none.
        if let Some(answer) = cached.and_then(|list| look_up(&list, &cert, &keys, now)) {
            return answer;
        }
    }
    Answer::Unknown
}

/// The http(s) addresses of the lists `cert` can be on.
fn addresses(cert: &X509Certificate) -> Vec<String> {
    let mut out = Vec::new();
    for ext in cert.extensions() {
        let ParsedExtension::CRLDistributionPoints(points) = ext.parsed_extension() else { continue };
        for point in &points.points {
            let Some(DistributionPointName::FullName(names)) = &point.distribution_point else { continue };
            out.extend(names.iter().filter_map(|n| match n {
                GeneralName::URI(u) if u.starts_with("http://") || u.starts_with("https://") => Some(u.to_string()),
                _ => None,
            }));
        }
    }
    out
}

/// The keys (a SubjectPublicKeyInfo's contents) the issuer called `name` has.
fn keys_of(name: &[u8], known: &[Vec<u8>]) -> Vec<Vec<u8>> {
    let spki = |der: &[u8]| read(der).map(|(n, _)| n.body.to_vec());
    let mut out: Vec<Vec<u8>> = known
        .iter()
        .filter_map(|c| X509Certificate::from_der(c).ok())
        .filter(|(_, c)| c.subject().as_raw() == name)
        .filter_map(|(_, c)| spki(c.public_key().raw))
        .collect();
    let inner = read(name).map(|(n, _)| n.body.to_vec()).unwrap_or_default();
    out.extend(roots().iter().filter(|a| a.subject.as_ref() == inner).map(|a| a.subject_public_key_info.as_ref().to_vec()));
    out
}

/// What `list` says about `cert`. `None`: it is not a list of its issuer's that counts now.
fn look_up(list: &[u8], cert: &X509Certificate, keys: &[Vec<u8>], now: i64) -> Option<Answer> {
    let (_, list) = CertificateRevocationList::from_der(list).ok()?;
    let current = list.last_update().timestamp() <= now && list.next_update().is_none_or(|t| t.timestamp() >= now);
    if !current || list.issuer().as_raw() != cert.issuer().as_raw() {
        return None;
    }
    // A list of changes only (2.5.29.27): not being on it says nothing.
    if list.extensions().iter().any(|e| e.oid.as_bytes() == [0x55, 0x1d, 27]) {
        return None;
    }
    let algorithm = list.tbs_cert_list.signature.clone();
    let name = algorithm.algorithm.as_bytes();
    let signed = keys.iter().any(|spki| {
        let Some(parts) = super::asn1::read_all(spki) else { return false };
        let [key_type, key, ..] = parts.as_slice() else { return false };
        let Some(key) = key.body.strip_prefix(&[0]) else { return false };
        ec::all_verifiers().iter().any(|a| {
            let theirs = a.signature_alg_id();
            read(theirs.as_ref()).is_some_and(|(oid, _)| oid.body == name)
                && a.public_key_alg_id().as_ref() == key_type.body
                && a.verify_signature(key, list.tbs_cert_list.as_ref(), &list.signature_value.data).is_ok()
        })
    });
    if !signed {
        return None;
    }
    let found = list.iter_revoked_certificates().find(|r| r.raw_serial() == cert.raw_serial());
    Some(found.map_or(Answer::Good, |r| Answer::Withdrawn { at: r.revocation_date.timestamp() }))
}

fn cache_file(dir: &Path, url: &str) -> PathBuf {
    let name: String = Sha256::digest(url).iter().map(|b| format!("{b:02x}")).collect();
    dir.join(CACHE_DIR).join(format!("{name}.crl"))
}

fn keep(dir: &Path, file: &Path, list: &[u8]) {
    let dir = dir.join(CACHE_DIR);
    let _ = std::fs::create_dir_all(&dir);
    for old in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        if old.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|a| a > FORGET)) {
            let _ = std::fs::remove_file(old.path());
        }
    }
    if let Err(e) = crate::fsx::write_atomic(file, list) {
        tracing::warn!("[smime] the issuer's list was not kept: {e}");
    }
}

/// Reads one list. Plain http is how issuers publish them; the list is signed.
pub async fn download(url: &str) -> Result<Vec<u8>, String> {
    let client = crate::net_activity::http_client("certificate check", Some(TIMEOUT));
    let mut resp = client.send(client.get(url)).await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if out.len() + chunk.len() > MAX_BYTES {
            return Err("the list is too large".into());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::smime_tests::verify_as_known;
    use super::*;
    use std::cell::RefCell;

    const HERE: &[u8] = include_bytes!("../../tests/fixtures/smime/signed-listed.eml");
    const GONE: &[u8] = include_bytes!("../../tests/fixtures/smime/signed-withdrawn.eml");
    const MID: &[u8] = include_bytes!("../../tests/fixtures/smime/mid.crl");
    const ROOT: &[u8] = include_bytes!("../../tests/fixtures/smime/root.crl");

    fn now() -> i64 {
        crate::clock::now_secs()
    }

    /// A signature's chain, with the test root trusted for it as a user would.
    fn ready(raw: &[u8]) -> (tempfile::TempDir, Vec<String>) {
        let tmp = tempfile::tempdir().unwrap();
        let root = super::super::issuers::Trusted { cert: B64.encode(include_bytes!("../../tests/fixtures/smime/root.der")), domain: "x.test".into() };
        super::super::contacts::write_list(&tmp.path().join(super::super::issuers::FILE), &[root]).unwrap();
        super::super::prefs::save(tmp.path(), super::super::prefs::Prefs { check_withdrawn: true, ..Default::default() }).unwrap();
        let chain = verify_as_known(raw, now()).unwrap().chain;
        assert_eq!(chain.len(), 2, "the signer's and its issuer's");
        (tmp, chain)
    }

    #[test]
    fn a_withdrawn_certificate_is_found_and_lists_are_read_once_a_day() {
        let asked = RefCell::new(Vec::new());
        let fetch = |url: &str| {
            asked.borrow_mut().push(url.to_string());
            Ok(if url.ends_with("/mid.crl") { MID.to_vec() } else { ROOT.to_vec() })
        };
        let (tmp, chain) = ready(HERE);
        assert_eq!(check(tmp.path(), &chain, now(), fetch), Answer::Good);
        assert_eq!(asked.take(), ["http://lists.x.test/mid.crl", "http://lists.x.test/root.crl"], "no ldap");
        let gone = verify_as_known(GONE, now()).unwrap().chain;
        assert!(matches!(check(tmp.path(), &gone, now(), fetch), Answer::Withdrawn { at } if at > 1_700_000_000));
        assert!(asked.take().is_empty(), "read from the kept list");
    }

    #[test]
    fn nothing_is_asked_when_the_user_did_not_turn_it_on() {
        let (tmp, chain) = ready(GONE);
        super::super::prefs::save(tmp.path(), Default::default()).unwrap();
        assert_eq!(check(tmp.path(), &chain, now(), |_| panic!("asked")), Answer::Off);
    }

    #[test]
    fn a_list_that_is_missing_changed_or_over_says_nothing() {
        let (tmp, chain) = ready(HERE);
        assert_eq!(check(tmp.path(), &chain, now(), |_| Err("offline".into())), Answer::Unknown);
        assert_eq!(check(tmp.path(), &chain, now(), |_| Ok(b"<html>".to_vec())), Answer::Unknown);
        let mut changed = MID.to_vec();
        *changed.last_mut().unwrap() ^= 1;
        assert_eq!(check(tmp.path(), &chain, now(), |_| Ok(changed.clone())), Answer::Unknown);
        assert_eq!(check(tmp.path(), &chain, now(), |_| Ok(ROOT.to_vec())), Answer::Unknown, "another issuer's");
        assert_eq!(check(tmp.path(), &chain, 9_999_999_999, |url| Ok(if url.ends_with("/mid.crl") { MID } else { ROOT }.to_vec())), Answer::Unknown);
        assert!(!cache_file(tmp.path(), "http://lists.x.test/mid.crl").exists(), "none of them is kept");
    }
}
