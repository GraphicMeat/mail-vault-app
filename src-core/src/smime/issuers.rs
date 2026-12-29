//! Issuers the user trusts besides the built-in ones, such as a company's own. The app offers to
//! trust one on a mail it signed ([`Offer`], in [`super::Signature`]).
//!
//! Each is trusted for one mail domain only: a company's issuer vouches for its own people, and a
//! stranger who talks a user into trusting theirs still cannot sign as anybody's bank.

use super::contacts::{self, read_list, write_list, WRITE};
use super::{cert_info, E_NOT_A_CERT};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const FILE: &str = "smime-issuers.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Trusted {
    /// DER, base64. A certificate that no other one issued is its own issuer.
    pub cert: String,
    pub domain: String,
}

/// An issuer the user can choose to trust, which makes the signature `valid`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Offer {
    /// DER, base64.
    pub issuer: String,
    /// The certificate that signed the mail, kept with the choice so it can be answered encrypted.
    pub signer: String,
    pub domain: String,
    pub name: String,
    /// SHA-256, to compare with what the company says it is.
    pub fingerprint: String,
}

pub(super) fn domain_of(address: &str) -> &str {
    address.rsplit_once('@').map_or("", |(_, d)| d)
}

/// The trusted certificates for `domain`, DER.
pub(super) fn for_domain(list: &[Trusted], domain: &str) -> Vec<Vec<u8>> {
    list.iter().filter(|t| !domain.is_empty() && t.domain == domain).filter_map(|t| B64.decode(&t.cert).ok()).collect()
}

pub(super) fn offer(cert: &[u8], signer: &[u8], domain: &str) -> Option<Offer> {
    let info = cert_info(cert).ok()?;
    (!domain.is_empty()).then(|| Offer { issuer: B64.encode(cert), signer: B64.encode(signer), domain: domain.to_string(), name: info.name, fingerprint: info.fingerprint })
}

pub fn load(dir: &Path) -> Result<Vec<Trusted>, String> {
    read_list(&dir.join(FILE))
}

/// `issuer` and `signer`: DER, base64, as [`Offer`] gives them.
pub fn trust(dir: &Path, issuer: String, signer: &str, domain: &str) -> Result<(), String> {
    let signer = B64.decode(signer).map_err(|_| E_NOT_A_CERT)?;
    cert_info(&signer)?;
    cert_info(&B64.decode(&issuer).map_err(|_| E_NOT_A_CERT)?)?;
    contacts::add(dir, signer)?;
    let new = Trusted { cert: issuer, domain: domain.trim().to_lowercase() };
    let _one = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load(dir)?;
    if !new.domain.is_empty() && !list.contains(&new) {
        list.push(new);
        write_list(&dir.join(FILE), &list)?;
    }
    Ok(())
}

pub fn distrust(dir: &Path, fingerprint: &str, domain: &str) -> Result<(), String> {
    let _one = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load(dir)?;
    list.retain(|t| t.domain != domain || info(t).is_some_and(|i| i.fingerprint != fingerprint));
    write_list(&dir.join(FILE), &list)
}

fn info(trusted: &Trusted) -> Option<super::CertInfo> {
    cert_info(&B64.decode(&trusted.cert).ok()?).ok()
}

pub(super) fn listing(list: &[Trusted]) -> Vec<serde_json::Value> {
    let row = |t: &Trusted| info(t).map(|i| serde_json::json!({ "fingerprint": i.fingerprint, "name": i.name, "domain": t.domain, "notAfter": i.not_after }));
    list.iter().filter_map(row).collect()
}

#[cfg(test)]
mod tests {
    use super::super::smime_tests::{ann, built, NOW};
    use super::super::{seal, verify, Signature};
    use super::*;

    fn state(s: &Signature) -> (&'static str, Option<&'static str>) {
        (s.state, s.reason)
    }

    #[test]
    fn a_trusted_issuer_makes_its_domains_mail_valid_until_it_is_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let raw = seal(&built(), Some(&ann()), &[], false, NOW).unwrap();
        let check = |raw: &[u8]| verify(raw, NOW, || load(tmp.path()).unwrap()).unwrap();

        let before = check(&raw);
        assert_eq!(state(&before), ("unverified", Some("issuer")));
        let offer = before.trust.unwrap();
        assert_eq!((offer.name.as_str(), offer.domain.as_str()), ("TEST ONLY Mail Root", "x.test"));

        trust(tmp.path(), offer.issuer.clone(), &offer.signer, "elsewhere.test").unwrap();
        assert_eq!(state(&check(&raw)), ("unverified", Some("issuer")), "trusted for another domain");
        trust(tmp.path(), offer.issuer.clone(), &offer.signer, "x.test").unwrap();
        trust(tmp.path(), offer.issuer, &offer.signer, "X.test").unwrap();
        assert_eq!(contacts::load(tmp.path()).unwrap(), [ann().cert().unwrap()], "so an answer can be encrypted");
        assert_eq!(load(tmp.path()).unwrap().len(), 2, "kept once for each domain");
        let after = check(&raw);
        assert_eq!((state(&after), after.trust, after.cert.is_some()), (("valid", None), None, true));

        let forged = String::from_utf8(raw.clone()).unwrap().replace("noon", "nine");
        assert_eq!(state(&check(forged.as_bytes())), ("invalid", Some("changed")));

        distrust(tmp.path(), &offer.fingerprint, "x.test").unwrap();
        assert_eq!(state(&check(&raw)), ("unverified", Some("issuer")));
        assert_eq!(listing(&load(tmp.path()).unwrap())[0]["domain"], "elsewhere.test");
        assert!(trust(tmp.path(), "bm90IGEgY2VydA==".into(), &offer.signer, "x.test").is_err());
    }

    /// Mail whose certificate does not name the From address is not made right by any issuer.
    #[test]
    fn no_offer_when_the_address_is_wrong_or_the_mail_was_changed() {
        let raw = String::from_utf8(seal(&built(), Some(&ann()), &[], false, NOW).unwrap()).unwrap();
        let other = raw.replacen("Ann <ann@x.test>", "Zed <zed@x.test>", 1);
        assert!(verify(other.as_bytes(), NOW, Vec::new).unwrap().trust.is_none());
        assert!(verify(raw.replace("noon", "nine").as_bytes(), NOW, Vec::new).unwrap().trust.is_none());
    }

    /// Trusting a person's own certificate does not let that person vouch for a colleague.
    #[test]
    fn a_trusted_person_is_no_issuer() {
        let raw = include_bytes!("../../tests/fixtures/smime/signed-by-solo.eml");
        let signature = verify(raw, NOW, || vec![Trusted { cert: B64.encode(include_bytes!("../../tests/fixtures/smime/solo.der")), domain: "x.test".into() }]).unwrap();
        assert_eq!((state(&signature), signature.trust), (("unverified", Some("issuer")), None));
    }

    /// The issuer is not in the message: the signer's own certificate is what can be trusted.
    #[test]
    fn a_certificate_without_its_issuer_is_trusted_by_itself() {
        let mut alone = ann();
        alone.certs.truncate(1);
        let raw = seal(&built(), Some(&alone), &[], false, NOW).unwrap();
        let offer = verify(&raw, NOW, Vec::new).unwrap().trust.unwrap();
        assert_eq!(offer.name, "Ann Example");
        let kept = || vec![Trusted { cert: offer.issuer.clone(), domain: "x.test".into() }];
        assert_eq!(state(&verify(&raw, NOW, kept).unwrap()), ("valid", None));
        assert_eq!(state(&verify(&raw, 1_000_000_000, kept).unwrap()), ("unverified", Some("expired")), "not valid at that time");
    }
}
