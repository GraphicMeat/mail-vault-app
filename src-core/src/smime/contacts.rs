//! Other people's certificates, kept in one JSON file so mail can be encrypted to them (they are
//! public, so not in the keychain), and what an address can do with them and the user's own.
//!
//! A certificate comes in by reading a mail whose signature is `valid` ([`super::Signature`]), or
//! from a file the user picks. Only the first way is checked against the known issuers: a company's
//! own issuer is not one of them, and picking the file is the user's word for it.

use super::{blob, cert_info, encrypted_entity, issuers, open, seal, with_entity, CertInfo, StoredIdentity, E_DAMAGED};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use std::path::Path;
use std::sync::Mutex;

pub const FILE: &str = "smime-contacts.json";
/// `E_SMIME_NO_CERT: <address>, <address>`: whom the mail cannot be encrypted to.
pub const E_NO_CERT: &str = "E_SMIME_NO_CERT";
pub const E_NO_IDENTITY: &str = "E_SMIME_NO_IDENTITY: No imported certificate for the sender's address";

pub(super) static WRITE: Mutex<()> = Mutex::new(());

/// A JSON list; no file yet is an empty one.
pub(super) fn read_list<T: serde::de::DeserializeOwned>(file: &Path) -> Result<Vec<T>, String> {
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("Failed to read the certificates: {e}")),
    };
    serde_json::from_str(&text).map_err(|e| format!("Failed to read the certificates: {e}"))
}

pub(super) fn write_list<T: serde::Serialize>(file: &Path, list: &[T]) -> Result<(), String> {
    let text = serde_json::to_string(list).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(file, text.as_bytes()).map_err(|e| format!("Failed to keep the certificate: {e}"))
}

/// Every kept certificate (DER), oldest first.
pub fn load(dir: &Path) -> Result<Vec<Vec<u8>>, String> {
    Ok(read_list::<String>(&dir.join(FILE))?.iter().filter_map(|c| B64.decode(c).ok()).collect())
}

fn change(dir: &Path, change: impl FnOnce(&mut Vec<Vec<u8>>) -> bool) -> Result<Vec<Vec<u8>>, String> {
    let _one = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load(dir)?;
    if change(&mut list) {
        write_list(&dir.join(FILE), &list.iter().map(|c| B64.encode(c)).collect::<Vec<_>>())?;
    }
    Ok(list)
}

/// Keeps `cert`; one that is there already changes nothing.
pub fn add(dir: &Path, cert: Vec<u8>) -> Result<Vec<Vec<u8>>, String> {
    change(dir, |list| {
        let new = !list.contains(&cert);
        if new {
            list.push(cert);
        }
        new
    })
}

pub fn remove(dir: &Path, fingerprint: &str) -> Result<Vec<Vec<u8>>, String> {
    change(dir, |list| {
        list.retain(|c| cert_info(c).map_or(true, |i| i.fingerprint != fingerprint));
        true
    })
}

/// What the settings screen lists: the user's certificates, the ones kept in `dir`, the issuers the
/// user trusts and the choices made there.
pub fn listing(ids: &[StoredIdentity], dir: &Path) -> Result<serde_json::Value, String> {
    let own: Vec<CertInfo> = ids.iter().filter_map(|i| i.info().ok()).collect();
    let others: Vec<CertInfo> = load(dir)?.iter().filter_map(|c| cert_info(c).ok()).collect();
    Ok(serde_json::json!({ "identities": own, "contacts": others, "issuers": issuers::listing(&issuers::load(dir)?), "prefs": super::prefs::load(dir) }))
}

fn usable(info: &CertInfo, address: &str, now: i64) -> bool {
    info.emails.iter().any(|e| e.eq_ignore_ascii_case(address)) && (info.not_before..=info.not_after).contains(&now)
}

/// The user's certificate for `address` that is valid now and does what `can` asks, the one that
/// lasts longest first.
fn own<'a>(ids: &'a [StoredIdentity], address: &str, now: i64, can: fn(&CertInfo) -> bool) -> Option<&'a StoredIdentity> {
    let address = bare(address);
    ids.iter()
        .filter_map(|id| Some((id.info().ok()?, id)))
        .filter(|(info, _)| can(info) && usable(info, address, now))
        .max_by_key(|(info, _)| info.not_after)
        .map(|(_, id)| id)
}

/// The certificate to encrypt to `address` with: the user's own, or the kept one
/// that was issued last (opening an old mail can bring in an old certificate later).
fn cert_for(ids: &[StoredIdentity], contacts: &[Vec<u8>], address: &str, now: i64) -> Option<Vec<u8>> {
    let address = bare(address);
    if let Some(id) = own(ids, address, now, |i| i.can_encrypt) {
        return id.cert().ok();
    }
    contacts
        .iter()
        .filter(|c| super::public_key(c).is_ok())
        .filter_map(|c| Some((cert_info(c).ok()?, c)))
        .filter(|(info, _)| info.can_encrypt && usable(info, address, now))
        .max_by_key(|(info, _)| info.not_before)
        .map(|(_, c)| c.clone())
}

/// What compose can offer for a sender and recipients.
#[derive(Debug, Clone, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub can_sign: bool,
    /// The sender has a certificate to read the Sent copy with.
    pub can_encrypt: bool,
    /// Recipients with no certificate: nothing can be encrypted while there is one.
    pub missing: Vec<String>,
}

/// The address of `Name <a@b>`, or the text itself.
fn bare(address: &str) -> &str {
    address.rsplit_once('<').map_or(address, |(_, a)| a.trim_end().trim_end_matches('>')).trim()
}

pub fn offer(ids: &[StoredIdentity], contacts: &[Vec<u8>], from: &str, to: &[String], now: i64) -> Offer {
    Offer {
        can_sign: own(ids, from, now, |i| i.can_sign).is_some(),
        can_encrypt: own(ids, from, now, |i| i.can_encrypt).is_some(),
        missing: to.iter().filter(|a| cert_for(ids, contacts, a, now).is_none()).cloned().collect(),
    }
}

/// What a message is asked to go out with.
#[derive(Debug, Clone, Copy, Default, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(default)]
pub struct Protect {
    pub sign: bool,
    pub encrypt: bool,
}

/// What [`protect`] works with. Debug prints counts only: the keys are secret.
#[derive(Clone, Default)]
pub struct Keys {
    pub ids: Vec<StoredIdentity>,
    pub contacts: Vec<Vec<u8>>,
    /// Where [`super::bcc_sent`] keeps who already has a copy. `None`: a send that breaks half-way is
    /// never tried again by itself.
    pub dir: Option<std::path::PathBuf>,
    /// [`super::prefs::Prefs::hide_subject`].
    pub hide_subject: bool,
}

impl Keys {
    /// `ids` with what `dir` holds besides them.
    pub fn load(ids: Vec<StoredIdentity>, dir: &Path) -> Result<Keys, String> {
        Ok(Keys { ids, contacts: load(dir)?, dir: Some(dir.to_path_buf()), hide_subject: super::prefs::load(dir).hide_subject })
    }
}

impl std::fmt::Debug for Keys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Keys {{ ids: {}, contacts: {} }}", self.ids.len(), self.contacts.len())
    }
}

impl Protect {
    pub fn any(self) -> bool {
        self.sign || self.encrypt
    }

    pub fn is_off(&self) -> bool {
        !self.any()
    }
}

/// `raw` as `protect` asks, from `from` to every address in `to`. Fails, and never sends less than
/// was asked, when a certificate is missing, one of a `bcc` person among them. The Bcc people are
/// not among the readers, whose list is inside the mail for all of them to see: each gets a copy of
/// their own when it is sent ([`for_bcc`]).
pub fn protect(raw: &[u8], protect: Protect, keys: &Keys, from: &str, to: &[String], bcc: &[String], now: i64) -> Result<Vec<u8>, String> {
    let Keys { ids, contacts, .. } = keys;
    let signer = match protect.sign {
        true => Some(own(ids, from, now, |i| i.can_sign).ok_or(E_NO_IDENTITY)?),
        false => None,
    };
    let mut certs = Vec::new();
    if protect.encrypt {
        let missing = offer(ids, contacts, from, &[to, bcc].concat(), now).missing;
        if !missing.is_empty() {
            return Err(format!("{E_NO_CERT}: {}", missing.join(", ")));
        }
        certs.push(own(ids, from, now, |i| i.can_encrypt).ok_or(E_NO_IDENTITY)?.cert()?);
        for cert in to.iter().filter_map(|a| cert_for(ids, contacts, a, now)) {
            if !certs.contains(&cert) {
                certs.push(cert);
            }
        }
    }
    seal(raw, signer, &certs, keys.hide_subject, now)
}

/// `raw`, an encrypted mail [`protect`] made, encrypted again for the Bcc person `to` and the sender
/// `from` only. Made from the finished bytes, so a queued or scheduled mail needs nothing extra kept.
pub fn for_bcc(raw: &[u8], keys: &Keys, from: &str, to: &str, now: i64) -> Result<Vec<u8>, String> {
    let (entity, _) = open(&blob(raw).ok_or(E_DAMAGED)?, &keys.ids)?;
    let mut certs = vec![own(&keys.ids, from, now, |i| i.can_encrypt).ok_or(E_NO_IDENTITY)?.cert()?];
    let cert = cert_for(&keys.ids, &keys.contacts, to, now).ok_or_else(|| format!("{E_NO_CERT}: {to}"))?;
    if !certs.contains(&cert) {
        certs.push(cert);
    }
    Ok(with_entity(raw, &encrypted_entity(&entity, &certs)?))
}

#[cfg(test)]
mod tests {
    use super::super::smime_tests::{ann, bob, built, kim, text_of, NOW};
    use super::super::{decrypt, verify};
    use super::*;

    fn list(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn certificates_are_kept_once_and_removed() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(load(tmp.path()).unwrap().is_empty());
        let cert = bob().cert().unwrap();
        add(tmp.path(), cert.clone()).unwrap();
        assert_eq!(add(tmp.path(), cert.clone()).unwrap(), [cert.clone()]);
        assert_eq!(load(tmp.path()).unwrap(), [cert.clone()]);
        assert!(remove(tmp.path(), &cert_info(&cert).unwrap().fingerprint).unwrap().is_empty());
        std::fs::write(tmp.path().join(FILE), "not json").unwrap();
        assert!(add(tmp.path(), cert).is_err(), "a file that does not read is never overwritten");
    }

    #[test]
    fn the_offer_names_who_has_no_certificate() {
        let contacts = [bob().cert().unwrap()];
        let all = offer(&[ann()], &contacts, "Ann@x.test", &list(&["robert@x.test", "zed@x.test"]), NOW);
        assert_eq!(all, Offer { can_sign: true, can_encrypt: true, missing: list(&["zed@x.test"]) });
        assert!(!offer(&[ann()], &contacts, "other@x.test", &[], NOW).can_sign);
        let expired = offer(&[ann()], &contacts, "ann@x.test", &list(&["bob@x.test"]), 9_999_999_999);
        assert_eq!((expired.can_sign, expired.missing.len()), (false, 1));
    }

    #[test]
    fn a_protected_message_reads_for_both_sides() {
        let both = Protect { sign: true, encrypt: true };
        let out = protect(&built(), both, &Keys { ids: vec![ann()], contacts: vec![bob().cert().unwrap()], ..Default::default() }, "ann@x.test", &list(&["bob@x.test"]), &[], NOW).unwrap();
        for id in [ann(), bob()] {
            let open = decrypt(&out, &[id]).unwrap();
            assert_eq!(text_of(&open).trim(), "Meet at noon.");
            assert_eq!(verify(&open, NOW, Vec::new).unwrap().reason, Some("issuer"));
        }
    }

    #[test]
    fn what_cannot_be_done_as_asked_is_refused() {
        let encrypt = Protect { sign: false, encrypt: true };
        let sign = Protect { sign: true, encrypt: false };
        let keys = Keys { ids: vec![ann()], contacts: vec![bob().cert().unwrap()], ..Default::default() };
        let go = |raw: &[u8], p, from: &str, to: &[&str]| protect(raw, p, &keys, from, &list(to), &[], NOW);
        assert_eq!(go(&built(), encrypt, "ann@x.test", &["bob@x.test", "zed@x.test"]).unwrap_err(), "E_SMIME_NO_CERT: zed@x.test");
        assert_eq!(go(&built(), sign, "alias@x.test", &["bob@x.test"]).unwrap_err(), E_NO_IDENTITY);
        assert_eq!(go(&built(), encrypt, "alias@x.test", &["bob@x.test"]).unwrap_err(), E_NO_IDENTITY);
        let bcc = protect(&built(), encrypt, &keys, "ann@x.test", &list(&["bob@x.test"]), &list(&["zed@x.test"]), NOW);
        assert_eq!(bcc.unwrap_err(), "E_SMIME_NO_CERT: zed@x.test");
    }

    #[test]
    fn a_bcc_person_gets_a_copy_of_their_own_and_stays_unseen() {
        let keys = Keys { ids: vec![ann()], contacts: vec![bob().cert().unwrap(), kim().cert().unwrap()], ..Default::default() };
        let both = Protect { sign: true, encrypt: true };
        let hidden = list(&["kim@x.test"]);
        let main = protect(&built(), both, &keys, "ann@x.test", &list(&["bob@x.test"]), &hidden, NOW).unwrap();
        assert_eq!(decrypt(&main, &[kim()]).unwrap_err(), super::super::E_NO_KEY, "the main mail does not name them");
        let copy = for_bcc(&main, &keys, "ann@x.test", "Kim <kim@x.test>", NOW).unwrap();
        assert_eq!(decrypt(&copy, &[bob()]).unwrap_err(), super::super::E_NO_KEY);
        for id in [ann(), kim()] {
            let open = decrypt(&copy, &[id]).unwrap();
            assert_eq!(text_of(&open).trim(), "Meet at noon.");
            assert_eq!(verify(&open, NOW, Vec::new).unwrap().reason, Some("issuer"), "still signed");
        }
        assert_eq!(for_bcc(&main, &keys, "ann@x.test", "zed@x.test", NOW).unwrap_err(), "E_SMIME_NO_CERT: zed@x.test");
    }
}
