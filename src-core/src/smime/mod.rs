//! S/MIME (RFC 8551, CMS RFC 5652): reads mail encrypted to the user's certificate, checks
//! signatures, and signs and encrypts outgoing mail. Pure Rust on every platform, so the sandboxed
//! and phone builds need no system crypto.
//!
//! Only a message that is S/MIME as a whole counts: its own Content-Type says so. A protected part
//! inside a larger message is left alone, because text a stranger put around ciphertext must never
//! be shown as one message with its plaintext (EFAIL), nor under the signature.
//!
//! A decrypted message is kept and read the way an OpenPGP one is (`crate::pgp`: the
//! `.decrypted/<uid>.eml` copy, `readable`). The copy still holds an inner signature, so it can be
//! checked again on every read, with no key.
//!
//! Certificates hold an RSA or an elliptic curve key ([`ec`]). Whether one was withdrawn is asked only
//! when the user wants it ([`withdrawn`]): the question tells the issuer that its mail is read.

pub mod asn1;
pub mod bcc_sent;
mod bp512;
pub mod contacts;
mod ec;
pub mod issuers;
pub mod prefs;
pub mod withdrawn;

use asn1::{read, read_all, tlv, to_der, Node, INTEGER, OCTETS, OID, SEQUENCE, SET};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use ec::{Private, Public};
use rsa::{Oaep, Pkcs1v15Encrypt, PrivateKey};
use serde::{Deserialize, Serialize};
use sha2_11::{Digest, Sha256, Sha384, Sha512};
use x509_parser::prelude::{FromDer, GeneralName, ParsedExtension, X509Certificate};

// A stable code the app maps to its catalog (`src/utils/smimeErrors.js`), then fixed English for
// the log, as `crate::pgp` does: a library's own words go to a `debug!` line only.
/// The part a signature travels in; readers do not list it as an attachment.
pub const SIGNATURE_MIME: &str = "application/pkcs7-signature";
pub const E_NOT_A_CERT: &str = "E_SMIME_NOT_A_CERT: Not a certificate file";
pub const E_PASSWORD: &str = "E_SMIME_PASSWORD: The password does not open this file";
pub const E_NO_PRIVATE_KEY: &str = "E_SMIME_NO_PRIVATE_KEY: The file holds no private key with its certificate";
pub const E_KEY_TYPE: &str = "E_SMIME_KEY_TYPE: Only RSA, NIST and Brainpool certificates are supported";
pub const E_NO_EMAIL: &str = "E_SMIME_NO_EMAIL: The certificate names no email address";
pub const E_DAMAGED: &str = "E_SMIME_DAMAGED: The S/MIME message is damaged";
pub const E_CIPHER: &str = "E_SMIME_CIPHER: The message uses a cipher that is not supported";
pub const E_NO_KEY: &str = "E_SMIME_NO_KEY: No imported certificate can decrypt this message";
pub const E_NOT_ENCRYPTED: &str = "E_SMIME_NOT_ENCRYPTED: The message is not S/MIME encrypted";
pub const E_SIGN: &str = "E_SMIME_SIGN: The message could not be signed";

fn failed(code: &str, detail: impl std::fmt::Display) -> String {
    tracing::debug!("[smime] {code}: {detail}");
    code.to_string()
}

// ── Object identifiers (DER contents) ───────────────────────────────────────

const OID_DATA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 7, 1];
const OID_SIGNED: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 7, 2];
const OID_ENVELOPED: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 7, 3];
const OID_AUTH_ENVELOPED: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 9, 16, 1, 23];
const OID_RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 1];
const OID_RSA_OAEP: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 7];
const OID_RSA_PSS: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 10];
/// sha1/256/384/512WithRSAEncryption share this prefix; the last byte differs.
const OID_PKCS1_PREFIX: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1];
const OID_ECDSA_PREFIX: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d];
const OID_ED25519: &[u8] = &[0x2b, 0x65, 0x70];
const OID_CONTENT_TYPE: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 9, 3];
const OID_MESSAGE_DIGEST: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 9, 4];
const OID_SIGNING_TIME: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 9, 5];
const OID_SHA1: &[u8] = &[0x2b, 0x0e, 3, 2, 26];
const OID_SHA256: &[u8] = &[0x60, 0x86, 0x48, 1, 0x65, 3, 4, 2, 1];
const OID_SHA384: &[u8] = &[0x60, 0x86, 0x48, 1, 0x65, 3, 4, 2, 2];
const OID_SHA512: &[u8] = &[0x60, 0x86, 0x48, 1, 0x65, 3, 4, 2, 3];
/// AES object identifiers share this prefix; the last byte names key size and mode.
const OID_AES_PREFIX: &[u8] = &[0x60, 0x86, 0x48, 1, 0x65, 3, 4, 1];
const OID_AES256_CBC: &[u8] = &[0x60, 0x86, 0x48, 1, 0x65, 3, 4, 1, 42];
const OID_3DES_CBC: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 3, 7];
/// id-kp-emailProtection.
const EKU_EMAIL: &[u8] = &[0x2b, 6, 1, 5, 5, 7, 3, 4];
/// id-kp-timeStamping.
const EKU_STAMP: &[u8] = &[0x2b, 6, 1, 5, 5, 7, 3, 8];

#[derive(Clone, Copy, PartialEq, Debug)]
enum Hash {
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

impl Hash {
    fn from_oid(oid: &[u8]) -> Option<Hash> {
        [(OID_SHA1, Hash::Sha1), (OID_SHA256, Hash::Sha256), (OID_SHA384, Hash::Sha384), (OID_SHA512, Hash::Sha512)]
            .into_iter()
            .find_map(|(o, h)| (o == oid).then_some(h))
    }

    fn digest(self, data: &[u8]) -> Vec<u8> {
        match self {
            Hash::Sha1 => sha1::Sha1::digest(data).to_vec(),
            Hash::Sha256 => Sha256::digest(data).to_vec(),
            Hash::Sha384 => Sha384::digest(data).to_vec(),
            Hash::Sha512 => Sha512::digest(data).to_vec(),
        }
    }
}

// ── Certificates ─────────────────────────────────────────────────────────────

/// One imported certificate with its private key, as the keychain holds it. The file's password is
/// not kept: the keychain protects the key.
#[derive(Clone, Serialize, Deserialize)]
pub struct StoredIdentity {
    /// PKCS#8 DER, base64.
    pub key: String,
    /// DER, base64: the user's own certificate, then the ones that issued it.
    pub certs: Vec<String>,
}

/// What Settings lists for a certificate.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CertInfo {
    /// SHA-256 of the certificate.
    pub fingerprint: String,
    pub name: String,
    pub emails: Vec<String>,
    pub issuer: String,
    /// Unix seconds.
    pub not_before: i64,
    pub not_after: i64,
    pub can_sign: bool,
    pub can_encrypt: bool,
}

fn name_of(name: &x509_parser::x509::X509Name) -> String {
    let first = |mut it: Box<dyn Iterator<Item = &x509_parser::x509::AttributeTypeAndValue> + '_>| it.next().and_then(|a| a.as_str().ok()).map(str::to_string);
    first(Box::new(name.iter_common_name()))
        .or_else(|| first(Box::new(name.iter_organization())))
        .or_else(|| first(Box::new(name.iter_email())))
        .unwrap_or_default()
}

/// What a DER certificate says about its holder.
pub fn cert_info(der: &[u8]) -> Result<CertInfo, String> {
    let (_, cert) = X509Certificate::from_der(der).map_err(|e| failed(E_NOT_A_CERT, e))?;
    let mut emails: Vec<String> = Vec::new();
    if let Ok(Some(san)) = cert.subject_alternative_name() {
        emails.extend(san.value.general_names.iter().filter_map(|n| match n {
            GeneralName::RFC822Name(e) => Some(e.to_lowercase()),
            _ => None,
        }));
    }
    for e in cert.subject().iter_email().filter_map(|a| a.as_str().ok()) {
        let e = e.to_lowercase();
        if !emails.contains(&e) {
            emails.push(e);
        }
    }
    let (mut can_sign, mut can_encrypt) = (true, true);
    for ext in cert.extensions() {
        if let ParsedExtension::KeyUsage(ku) = ext.parsed_extension() {
            can_sign = ku.digital_signature() || ku.non_repudiation();
            let agrees = cert.public_key().algorithm.algorithm.as_bytes() == ec::OID_EC_KEY && ku.key_agreement();
            can_encrypt = agrees || ku.key_encipherment() || ku.data_encipherment();
        }
    }
    let name = name_of(cert.subject());
    Ok(CertInfo {
        fingerprint: Sha256::digest(der).iter().map(|b| format!("{b:02X}")).collect(),
        name: if name.is_empty() { emails.first().cloned().unwrap_or_default() } else { name },
        emails,
        issuer: name_of(cert.issuer()),
        not_before: cert.validity().not_before.timestamp(),
        not_after: cert.validity().not_after.timestamp(),
        can_sign,
        can_encrypt,
    })
}

fn public_key(cert: &[u8]) -> Result<Public, String> {
    let (_, cert) = X509Certificate::from_der(cert).map_err(|e| failed(E_NOT_A_CERT, e))?;
    Public::from_der(cert.public_key().raw)
}

impl StoredIdentity {
    fn der(&self) -> Result<Vec<Vec<u8>>, String> {
        self.certs.iter().map(|c| B64.decode(c).map_err(|e| failed(E_NOT_A_CERT, e))).collect()
    }

    /// The user's own certificate, DER.
    pub fn cert(&self) -> Result<Vec<u8>, String> {
        self.certs.first().and_then(|c| B64.decode(c).ok()).ok_or_else(|| E_NOT_A_CERT.to_string())
    }

    pub fn info(&self) -> Result<CertInfo, String> {
        cert_info(&self.cert()?)
    }

    fn private(&self) -> Result<Private, String> {
        let der = B64.decode(&self.key).map_err(|e| failed(E_NO_PRIVATE_KEY, e))?;
        Private::from_der(&der)
    }
}

/// The certificates with a private key in a `.p12` / `.pfx` file, each with the ones that issued it.
pub fn import_p12(file: &[u8], password: &str) -> Result<Vec<StoredIdentity>, String> {
    use p12_keystore::{error::Error, Pkcs12Archive};
    let open = |bytes: &[u8]| {
        Pkcs12Archive::from_pkcs12(bytes, password).map_err(|e| {
            let code = match e {
                Error::MacError(_) | Error::UnpadError | Error::Pkcs5Error(_) => E_PASSWORD,
                _ => E_NOT_A_CERT,
            };
            failed(code, e)
        })
    };
    // Some exporters write BER where the reader wants DER.
    let archive = match open(file) {
        Err(e) if e == E_NOT_A_CERT => open(&to_der(file).ok_or(E_NOT_A_CERT)?),
        other => other,
    }?;
    let certs: Vec<Vec<u8>> = archive.certs.iter().map(|c| c.cert.as_der().to_vec()).collect();
    let mut out = Vec::new();
    let mut refused = E_NO_PRIVATE_KEY;
    for bag in &archive.keys {
        let der = bag.key.as_der();
        let Ok(key) = Private::from_der(der) else {
            refused = E_KEY_TYPE;
            continue;
        };
        let public = key.public();
        let Some(own) = certs.iter().find(|c| public_key(c).is_ok_and(|p| p == public)) else { continue };
        if cert_info(own)?.emails.is_empty() {
            refused = E_NO_EMAIL;
            continue;
        }
        out.push(StoredIdentity { key: B64.encode(der), certs: chain_of(own, &certs).iter().map(|c| B64.encode(c)).collect() });
    }
    if out.is_empty() { Err(refused.to_string()) } else { Ok(out) }
}

/// `own`, its issuer, that one's issuer, as far as `all` goes.
fn chain_of(own: &[u8], all: &[Vec<u8>]) -> Vec<Vec<u8>> {
    let mut chain = vec![own.to_vec()];
    loop {
        let next = {
            let Ok((_, last)) = X509Certificate::from_der(&chain[chain.len() - 1]) else { break };
            all.iter().find(|c| {
                !chain.contains(c) && X509Certificate::from_der(c).is_ok_and(|(_, c)| c.subject().as_raw() == last.issuer().as_raw())
            })
        };
        let Some(next) = next.cloned() else { break };
        chain.push(next);
    }
    chain
}

/// Somebody else's certificate (`.cer`, `.crt`, `.pem`, `.p7b`), to encrypt mail to them: the
/// first in the file that names an email address and takes encryption.
pub fn import_cert(file: &[u8]) -> Result<Vec<u8>, String> {
    let text = String::from_utf8_lossy(file);
    let der = match text.find("-----BEGIN ") {
        Some(at) => {
            let body: String = text[at..].lines().skip(1).take_while(|l| !l.starts_with("-----")).map(str::trim).collect();
            B64.decode(body).map_err(|e| failed(E_NOT_A_CERT, e))?
        }
        None => file.to_vec(),
    };
    let der = to_der(&der).ok_or(E_NOT_A_CERT)?;
    let found = match signed_content(&der) {
        Some(sd) => sd.certs,
        None => vec![der.clone()],
    };
    let mut refused = E_NOT_A_CERT.to_string();
    for cert in found {
        match cert_info(&cert) {
            Ok(info) if info.emails.is_empty() => refused = E_NO_EMAIL.into(),
            Ok(info) if info.can_encrypt => match public_key(&cert) {
                Ok(_) => return Ok(cert),
                Err(e) => refused = e,
            },
            Ok(_) => {}
            Err(e) => refused = e,
        }
    }
    Err(refused)
}

// ── What a message is ───────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Encrypted,
    /// Signed, with the message inside the CMS blob: unreadable until [`unwrap_signed`].
    SignedOpaque,
    /// `multipart/signed`: readable as it is.
    SignedDetached,
}

/// The header block of a message.
fn head(raw: &[u8]) -> &[u8] {
    let mut at = 0;
    for line in raw.split_inclusive(|&b| b == b'\n') {
        if line == b"\n" || line == b"\r\n" {
            break;
        }
        at += line.len();
    }
    &raw[..at]
}

/// What S/MIME made of `raw` as a whole. Cheap for every other message: only its headers are read.
pub fn kind(raw: &[u8]) -> Option<Kind> {
    let head = head(raw);
    let has = |needle: &[u8]| head.windows(needle.len()).any(|w| w.eq_ignore_ascii_case(needle));
    if !has(b"pkcs7-") && !has(b".p7m") {
        return None;
    }
    let (headers, _) = mailparse::parse_headers(head).ok()?;
    let value = headers.iter().find(|h| h.get_key().eq_ignore_ascii_case("Content-Type"))?.get_value();
    let ctype = mailparse::parse_content_type(&value);
    let param = |name: &str| ctype.params.get(name).map(|v| v.to_ascii_lowercase());
    match ctype.mimetype.to_ascii_lowercase().as_str() {
        "multipart/signed" => param("protocol").filter(|p| p.ends_with("pkcs7-signature")).map(|_| Kind::SignedDetached),
        "application/pkcs7-mime" | "application/x-pkcs7-mime" | "application/octet-stream" => {
            if ctype.mimetype.ends_with("octet-stream") && !has(b".p7m") {
                return None;
            }
            match param("smime-type").as_deref() {
                Some("enveloped-data" | "authenveloped-data") => Some(Kind::Encrypted),
                Some("signed-data") => Some(Kind::SignedOpaque),
                Some(_) => None,
                None => match content_info(&blob(raw)?)?.0.as_slice() {
                    OID_ENVELOPED | OID_AUTH_ENVELOPED => Some(Kind::Encrypted),
                    OID_SIGNED => Some(Kind::SignedOpaque),
                    _ => None,
                },
            }
        }
        _ => None,
    }
}

pub fn is_encrypted(raw: &[u8]) -> bool {
    kind(raw) == Some(Kind::Encrypted)
}

/// The CMS blob a `pkcs7-mime` message carries, as DER.
fn blob(raw: &[u8]) -> Option<Vec<u8>> {
    to_der(&mailparse::parse_mail(raw).ok()?.get_body_raw().ok()?)
}

/// A ContentInfo's type and content.
fn content_info(der: &[u8]) -> Option<(Vec<u8>, Node<'_>)> {
    let parts = read(der)?.0.children()?;
    let [oid, content, ..] = parts.as_slice() else { return None };
    (oid.tag == OID && content.tag == 0xa0).then_some(())?;
    Some((oid.body.to_vec(), read(content.body)?.0))
}

// ── Decryption ───────────────────────────────────────────────────────────────

/// `raw` decrypted into a whole message: its own headers, then the decrypted entity, with the two
/// `X-MailVault-*` headers of a decrypted copy first (`crate::pgp`).
pub fn decrypt(raw: &[u8], ids: &[StoredIdentity]) -> Result<Vec<u8>, String> {
    if !is_encrypted(raw) {
        return Err(E_NOT_ENCRYPTED.to_string());
    }
    let (entity, fingerprint) = open(&blob(raw).ok_or(E_DAMAGED)?, ids)?;
    let mut out = crate::pgp::copy_headers(&format!("smime:{fingerprint}"), raw);
    out.extend(opened(raw, &entity));
    Ok(out)
}

/// What stands in the Subject everybody can read when the real one is inside (RFC 9788, 4.2).
pub const HIDDEN_SUBJECT: &str = "[...]";
/// The headers that also go inside an encrypted mail, where nobody else reads or changes them.
const INSIDE: [&str; 5] = ["from", "to", "cc", "subject", "date"];

/// Each header field of `raw`, folded lines and all, with its name in small letters.
fn fields(raw: &[u8]) -> Vec<(String, Vec<u8>)> {
    let mut out: Vec<(String, Vec<u8>)> = Vec::new();
    for line in head(raw).split_inclusive(|&b| b == b'\n') {
        match out.last_mut() {
            Some((_, field)) if matches!(line.first(), Some(b' ' | b'\t')) => field.extend_from_slice(line),
            _ => out.push((String::from_utf8_lossy(line.split(|&b| b == b':').next().unwrap_or_default()).trim().to_ascii_lowercase(), line.to_vec())),
        }
    }
    out
}

fn body_of(raw: &[u8]) -> &[u8] {
    let rest = &raw[head(raw).len()..];
    rest.strip_prefix(b"\r\n").or_else(|| rest.strip_prefix(b"\n")).unwrap_or(rest)
}

/// A mail that was opened: `raw`'s headers around the `entity` it held. Headers the sender put
/// inside (RFC 9788, and Thunderbird's older `protected-headers`) count over the ones outside:
/// the subject always, To and Cc where there is none outside. From stays the one outside, which is
/// what a signature is compared with.
pub(crate) fn opened(raw: &[u8], entity: &[u8]) -> Vec<u8> {
    let marked = |e: &[u8]| {
        let head = head(e).to_ascii_lowercase();
        ["hp=\"cipher\"", "hp=cipher", "hp=\"clear\"", "hp=clear", "protected-headers="].iter().any(|m| head.windows(m.len()).any(|w| w == m.as_bytes()))
    };
    let signed = || match kind(entity)? {
        Kind::SignedDetached => detached(entity).map(|(part, _)| part.to_vec()),
        Kind::SignedOpaque => signed_content(&blob(entity)?)?.content,
        Kind::Encrypted => None,
    };
    let inside = if marked(entity) { fields(entity) } else { signed().filter(|e| marked(e)).map(|e| fields(&e)).unwrap_or_default() };
    let mut outside = fields(&crate::pgp::headers_without_content(raw));
    for (name, field) in inside {
        let held = outside.iter().any(|(n, _)| *n == name);
        match name.as_str() {
            "subject" => outside.retain(|(n, _)| n != "subject"),
            "to" | "cc" if !held => {}
            _ => continue,
        }
        outside.push((name, field));
    }
    let mut out: Vec<u8> = outside.into_iter().flat_map(|(_, f)| f).collect();
    out.extend(content_headers(entity));
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(body_of(entity));
    out
}

/// The subject of `opened`, when it is not the one `raw` shows everybody.
pub fn subject_inside(raw: &[u8], opened: &[u8]) -> Option<String> {
    use mailparse::MailHeaderMap;
    let subject = |raw: &[u8]| mailparse::parse_headers(head(raw)).ok()?.0.get_first_value("Subject");
    subject(opened).filter(|s| Some(s) != subject(raw).as_ref())
}

/// `raw`'s headers around another entity (its Content-* headers, a blank line, its body).
fn with_entity(raw: &[u8], entity: &[u8]) -> Vec<u8> {
    let mut out = crate::pgp::headers_without_content(raw);
    out.extend_from_slice(entity);
    out
}

fn open(der: &[u8], ids: &[StoredIdentity]) -> Result<(Vec<u8>, String), String> {
    let damaged = || E_DAMAGED.to_string();
    let (oid, content) = content_info(der).ok_or_else(damaged)?;
    let authenticated = oid == OID_AUTH_ENVELOPED;
    if !authenticated && oid != OID_ENVELOPED {
        return Err(E_NOT_ENCRYPTED.to_string());
    }
    let mut parts = content.children().ok_or_else(damaged)?.into_iter().skip(1).filter(|n| n.tag != 0xa0);
    let recipients = parts.next().filter(|n| n.tag == SET).and_then(|n| n.children()).ok_or_else(damaged)?;
    let sealed = parts.next().filter(|n| n.tag == SEQUENCE).and_then(|n| n.children()).ok_or_else(damaged)?;
    let [_, cipher, ciphertext, ..] = sealed.as_slice() else { return Err(damaged()) };
    let cipher = cipher.children().ok_or_else(damaged)?;
    let ciphertext = ciphertext.octets().ok_or_else(damaged)?;
    let (mut aad, mut mac) = (Vec::new(), &[][..]);
    for rest in parts {
        match rest.tag {
            0xa1 if authenticated => aad = tlv(SET, &[rest.body]),
            OCTETS => mac = rest.body,
            _ => {}
        }
    }

    for id in ids {
        let Ok(cert) = id.cert() else { continue };
        let Ok(private) = id.private() else { continue };
        for recipient in &recipients {
            let key = match &private {
                Private::Rsa(k) if recipient.tag == SEQUENCE => transported_key(k, recipient, &cert),
                Private::Rsa(_) => None,
                _ if recipient.tag == 0xa1 => private.open(recipient, |rid| names(rid, &cert)),
                _ => None,
            };
            let key = match key {
                Some(Ok(key)) => key,
                Some(Err(e)) if e == E_CIPHER => return Err(e),
                _ => continue,
            };
            let plain = decipher(&cipher, &key, &ciphertext, &aad, mac)?;
            return Ok((plain, cert_info(&cert)?.fingerprint));
        }
    }
    Err(E_NO_KEY.to_string())
}

/// Whether a recipient or signer identifier (issuer and serial, or key identifier) means `cert`.
fn names(id: &Node, cert: &[u8]) -> bool {
    let Ok((_, cert)) = X509Certificate::from_der(cert) else { return false };
    if id.tag == SEQUENCE {
        return id.children().is_some_and(|c| matches!(c.as_slice(), [issuer, serial, ..]
            if issuer.raw == cert.issuer().as_raw() && serial.body == cert.raw_serial()));
    }
    let Some(ski) = id.octets() else { return false };
    let ski = if id.tag == 0xa0 { read(id.body).map(|(n, _)| n.body.to_vec()).unwrap_or_default() } else { ski };
    let found = cert.extensions().iter().any(|e| matches!(e.parsed_extension(), ParsedExtension::SubjectKeyIdentifier(k) if k.0 == ski));
    found
}

/// The content key a KeyTransRecipientInfo holds for `cert`. `None`: it is not for that one.
fn transported_key(key: &PrivateKey, info: &Node, cert: &[u8]) -> Option<Result<Vec<u8>, String>> {
    let fields = info.children()?;
    let [_, rid, alg, wrapped, ..] = fields.as_slice() else { return None };
    names(rid, cert).then(|| unwrap_key(key, alg, wrapped.body))
}

/// The key the content is encrypted with.
fn unwrap_key(key: &PrivateKey, alg: &Node, wrapped: &[u8]) -> Result<Vec<u8>, String> {
    let alg = alg.children().ok_or(E_DAMAGED)?;
    let oid = alg.first().ok_or(E_DAMAGED)?.body;
    let wrong = |e: rsa::Error| failed(E_NO_KEY, e);
    if oid == OID_RSA {
        return key.decrypt(Pkcs1v15Encrypt, wrapped).map_err(wrong);
    }
    if oid != OID_RSA_OAEP {
        return Err(failed(E_CIPHER, "key transport"));
    }
    let hash_at = |tag: u8| -> Option<Hash> {
        let Some(params) = alg.get(1).and_then(|p| p.children()) else { return Some(Hash::Sha1) };
        let Some(field) = params.iter().find(|n| n.tag == tag) else { return Some(Hash::Sha1) };
        let mut alg = read(field.body)?.0.children()?;
        if tag == 0xa1 {
            alg = alg.get(1)?.children()?; // MGF1, and the hash it uses.
        }
        Hash::from_oid(alg.first()?.body)
    };
    let (Some(hash), Some(mgf)) = (hash_at(0xa0), hash_at(0xa1)) else { return Err(failed(E_CIPHER, "OAEP hash")) };
    use sha1::Sha1;
    match (hash, mgf) {
        (Hash::Sha1, Hash::Sha1) => key.decrypt(Oaep::<Sha1>::new(), wrapped),
        (Hash::Sha256, Hash::Sha256) => key.decrypt(Oaep::<Sha256>::new(), wrapped),
        (Hash::Sha256, Hash::Sha1) => key.decrypt(Oaep::<Sha256, Sha1>::new_with_mgf_hash(), wrapped),
        (Hash::Sha384, Hash::Sha384) => key.decrypt(Oaep::<Sha384>::new(), wrapped),
        (Hash::Sha512, Hash::Sha512) => key.decrypt(Oaep::<Sha512>::new(), wrapped),
        _ => return Err(failed(E_CIPHER, "OAEP hashes")),
    }
    .map_err(wrong)
}

fn decipher(alg: &[Node], key: &[u8], data: &[u8], aad: &[u8], mac: &[u8]) -> Result<Vec<u8>, String> {
    use cbc::cipher::{block_padding::Pkcs7, BlockModeDecrypt, KeyIvInit};
    let [oid, params, ..] = alg else { return Err(E_CIPHER.to_string()) };
    macro_rules! cbc {
        ($cipher:ty) => {
            cbc::Decryptor::<$cipher>::new_from_slices(key, params.body)
                .map_err(|e| failed(E_DAMAGED, e))?
                .decrypt_padded_vec::<Pkcs7>(data)
                .map_err(|e| failed(E_DAMAGED, e))
        };
    }
    if oid.body == OID_3DES_CBC {
        return cbc!(des::TdesEde3);
    }
    match oid.body.strip_prefix(OID_AES_PREFIX) {
        Some([2]) => cbc!(aes::Aes128),
        Some([22]) => cbc!(aes::Aes192),
        Some([42]) => cbc!(aes::Aes256),
        Some([n @ (6 | 26 | 46)]) => {
            let nonce = params.children().and_then(|p| p.first().map(|n| n.body.to_vec())).ok_or(E_DAMAGED)?;
            gcm(*n, key, &nonce, data, aad, mac)
        }
        _ => Err(failed(E_CIPHER, format!("content cipher {:02x?}", oid.body))),
    }
}

fn gcm(kind: u8, key: &[u8], nonce: &[u8], data: &[u8], aad: &[u8], mac: &[u8]) -> Result<Vec<u8>, String> {
    use aes_gcm::aead::{consts::{U12, U16}, Aead, KeyInit, Payload};
    use aes_gcm::AesGcm;
    let msg = [data, mac].concat();
    macro_rules! open {
        ($cipher:ty, $tag:ty) => {
            AesGcm::<$cipher, U12, $tag>::new_from_slice(key)
                .map_err(|e| failed(E_DAMAGED, e))?
                .decrypt(nonce.try_into().map_err(|_| failed(E_CIPHER, "GCM nonce length"))?, Payload { msg: &msg, aad })
                .map_err(|e| failed(E_DAMAGED, e))
        };
    }
    match (kind, mac.len()) {
        (6, 16) => open!(aes::Aes128, U16),
        (26, 16) => open!(aes::Aes192, U16),
        (46, 16) => open!(aes::Aes256, U16),
        (6, 12) => open!(aes::Aes128, U12),
        (26, 12) => open!(aes::Aes192, U12),
        (46, 12) => open!(aes::Aes256, U12),
        _ => Err(failed(E_CIPHER, "GCM tag length")),
    }
}

// ── Signatures ───────────────────────────────────────────────────────────────

/// What the reader shows about a signature.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Signature {
    /// `valid`: unchanged, from the address in From, by a certificate from a known issuer.
    /// `unverified`: nothing is wrong with the mail as far as it could be checked, `reason` says
    /// what is missing. `invalid`: the mail is not what was signed.
    pub state: &'static str,
    /// For `unverified`: `issuer` (not a known one), `expired` (the certificate, when it signed),
    /// `address` (the certificate is somebody else's), `unsupported` (an algorithm too old or too
    /// new). For `invalid`: `changed`, `damaged`.
    pub reason: Option<&'static str>,
    pub name: String,
    pub email: String,
    pub issuer: String,
    /// When the signer says it was signed, Unix seconds.
    pub signed_at: Option<i64>,
    /// With reason `issuer`: whom the user can trust to make it `valid`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trust: Option<issuers::Offer>,
    /// When `valid`: the signer's certificate and the ones that issued it (DER, base64), to ask
    /// whether one was withdrawn ([`withdrawn::check`]) once the mail is on screen.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub chain: Vec<String>,
    /// The signer's certificate (DER) when `valid`, so mail can be encrypted to them.
    #[serde(skip)]
    pub cert: Option<Vec<u8>>,
}

struct SignedData<'a> {
    content: Option<Vec<u8>>,
    certs: Vec<Vec<u8>>,
    signers: Vec<Node<'a>>,
}

fn signed_content(der: &[u8]) -> Option<SignedData<'_>> {
    let (oid, content) = content_info(der)?;
    if oid != OID_SIGNED {
        return None;
    }
    let fields = content.children()?;
    let encapsulated = fields.get(2)?.children()?;
    let content = match encapsulated.get(1) {
        Some(wrapper) => Some(read(wrapper.body)?.0.octets()?),
        None => None,
    };
    let certs = fields.iter().find(|n| n.tag == 0xa0).and_then(|n| n.children()).unwrap_or_default();
    Some(SignedData {
        content,
        certs: certs.iter().filter(|c| c.tag == SEQUENCE).map(|c| c.raw.to_vec()).collect(),
        signers: fields.iter().skip(3).rfind(|n| n.tag == SET).and_then(|n| n.children()).unwrap_or_default(),
    })
}

/// A message signed the opaque way as a readable one; anything else as it is.
pub fn unwrap_signed(raw: Vec<u8>) -> Vec<u8> {
    if kind(&raw) != Some(Kind::SignedOpaque) {
        return raw;
    }
    let entity = blob(&raw).and_then(|der| signed_content(&der)?.content);
    entity.map(|e| opened(&raw, &e)).unwrap_or(raw)
}

/// The first part of a `multipart/signed` body exactly as it was signed, and the signature's blob.
fn detached(raw: &[u8]) -> Option<(&[u8], Vec<u8>)> {
    let mail = mailparse::parse_mail(raw).ok()?;
    let blob = to_der(&mail.subparts.get(1)?.get_body_raw().ok()?)?;
    let delimiter = format!("--{}", mail.ctype.params.get("boundary")?).into_bytes();
    // Where each delimiter line starts and ends. The line break before one belongs to it.
    let mut marks = Vec::new();
    let mut at = head(raw).len();
    for line in raw[at..].split_inclusive(|&b| b == b'\n') {
        let trimmed = line.trim_ascii_end();
        if trimmed == delimiter {
            marks.push((at, at + line.len()));
            if marks.len() == 2 {
                break;
            }
        }
        at += line.len();
    }
    let [(_, start), (end, _)] = marks.as_slice() else { return None };
    let part = raw.get(*start..*end)?;
    let part = part.strip_suffix(b"\n").unwrap_or(part);
    Some((part.strip_suffix(b"\r").unwrap_or(part), blob))
}

fn crlf(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + data.len() / 40);
    for (i, &b) in data.iter().enumerate() {
        if b == b'\n' && (i == 0 || data[i - 1] != b'\r') {
            out.push(b'\r');
        }
        out.push(b);
    }
    out
}

/// The signature of `raw` (a message as it arrived, or its decrypted copy), checked. `None` when
/// it is not signed. `now`: Unix seconds. `trusted`: the issuers the user trusts, asked for only
/// when the built-in ones do not do.
pub fn verify(raw: &[u8], now: i64, trusted: impl FnOnce() -> Vec<issuers::Trusted>) -> Option<Signature> {
    let result = |state, reason| Signature { state, reason, name: String::new(), email: String::new(), issuer: String::new(), signed_at: None, trust: None, chain: Vec::new(), cert: None };
    let damaged = result("invalid", Some("damaged"));
    let (content, blob) = match kind(raw)? {
        Kind::Encrypted => return None,
        Kind::SignedOpaque => (None, blob(raw)),
        Kind::SignedDetached => match detached(raw) {
            Some((content, blob)) => (Some(content), Some(blob)),
            None => return Some(damaged),
        },
    };
    let Some(blob) = blob else { return Some(damaged) };
    let Some(signed) = signed_content(&blob) else { return Some(damaged) };
    let content = match (content, &signed.content) {
        (Some(c), _) => c,
        (None, Some(c)) => c.as_slice(),
        (None, None) => return Some(damaged),
    };
    Some(check(&signed, content, Some(&from_address(raw)), now, roots(), trusted).unwrap_or(damaged))
}

fn from_address(raw: &[u8]) -> String {
    let headers = mailparse::parse_headers(raw).map(|(h, _)| h).unwrap_or_default();
    // Two From headers: readers disagree on which one they show, so neither is vouched for.
    let mut from = headers.iter().filter(|h| h.get_key().eq_ignore_ascii_case("From"));
    let (Some(first), None) = (from.next(), from.next()) else { return String::new() };
    match mailparse::addrparse_header(first).ok().as_deref().map(|v| v.as_slice()) {
        Some([mailparse::MailAddr::Single(one)]) => one.addr.to_lowercase(),
        _ => String::new(),
    }
}

/// The signed content of a timestamp token (RFC 3161), and its signature judged at `now`: the issuers
/// are the built-in ones, and the certificate must be one for timestamps.
pub(crate) fn verify_stamp(token: &[u8], now: i64) -> Option<(Vec<u8>, Signature)> {
    let der = to_der(token)?;
    let signed = signed_content(&der)?;
    let content = signed.content.clone()?;
    let signature = check(&signed, &content, None, now, roots(), Vec::new)?;
    Some((content, signature))
}

/// The first signer's signature over `content`. `from`: the address the certificate must name;
/// `None` for a timestamp, whose certificate names none. `None`: it does not parse, or names no certificate
/// the message carries.
// shortcut: one signer, which is all mail clients write; look at the others if one ever does not.
fn check(signed: &SignedData, content: &[u8], from: Option<&str>, now: i64, roots: &[rustls_pki_types::TrustAnchor<'_>], trusted: impl FnOnce() -> Vec<issuers::Trusted>) -> Option<Signature> {
    use rustls_pki_types::{CertificateDer, UnixTime};
    let fields = signed.signers.first()?.children()?;
    let mut fields = fields.iter().skip(1);
    let sid = fields.next()?;
    let digest = Hash::from_oid(fields.next()?.children()?.first()?.body);
    let mut next = fields.next()?;
    let attrs = (next.tag == 0xa0).then_some(next);
    if attrs.is_some() {
        next = fields.next()?;
    }
    let algorithm = next.children()?;
    let signature = fields.next()?.body;

    let own = signed.certs.iter().find(|c| names(sid, c))?;
    let info = cert_info(own).ok()?;
    let usage = if from.is_some() { EKU_EMAIL } else { EKU_STAMP };
    let matches_from = from.is_none_or(|from| info.emails.iter().any(|e| e == from));
    let from = from.unwrap_or_default();
    let mut out = Signature {
        state: "unverified",
        reason: None,
        name: info.name,
        email: if matches_from { from.to_string() } else { info.emails.first().cloned().unwrap_or_default() },
        issuer: info.issuer,
        signed_at: None,
        trust: None,
        chain: Vec::new(),
        cert: None,
    };
    let Some(digest) = digest.filter(|d| *d != Hash::Sha1) else {
        out.reason = Some("unsupported");
        return Some(out);
    };

    // What the signature covers: the attributes, which hold the content's digest, or the content.
    let mut covered = content.to_vec();
    let mut unchanged = true;
    if let Some(attrs) = attrs {
        let list = attrs.children()?;
        let value = |oid: &[u8]| {
            let attr = list.iter().filter_map(|a| a.children()).find(|a| a.first().is_some_and(|o| o.body == oid))?;
            read(attr.get(1)?.body).map(|(n, _)| (n.tag, n.body))
        };
        let expected = value(OID_MESSAGE_DIGEST)?.1;
        // A mail stored with bare line feeds was signed with CRLF.
        unchanged = digest.digest(content) == expected || digest.digest(&crlf(content)) == expected;
        out.signed_at = value(OID_SIGNING_TIME).and_then(|(tag, body)| time(tag, body));
        covered = tlv(SET, &[attrs.body]);
    }
    if !unchanged {
        out.state = "invalid";
        out.reason = Some("changed");
        return Some(out);
    }

    let der = CertificateDer::from(own.as_slice());
    let (Ok(cert), Some(algorithm)) = (webpki::EndEntityCert::try_from(&der), verifier(&algorithm, digest)) else {
        out.reason = Some("unsupported");
        return Some(out);
    };
    let verified = algorithm.iter().map(|a| cert.verify_signature(*a, &covered, signature)).fold(None, |best: Option<Result<(), webpki::Error>>, r| match best {
        Some(Ok(())) => best,
        // "This key is not for this algorithm" says less than a signature that does not match.
        Some(Err(webpki::Error::InvalidSignatureForPublicKey)) if r.is_err() => best,
        _ => Some(r),
    });
    match verified {
        Some(Ok(())) => {}
        Some(Err(webpki::Error::InvalidSignatureForPublicKey)) => {
            out.state = "invalid";
            out.reason = Some("changed");
            return Some(out);
        }
        _ => {
            out.reason = Some("unsupported");
            return Some(out);
        }
    }

    // An old mail was signed with a certificate that has since expired, as every one does: it is
    // judged at the time it was signed.
    let at = out.signed_at.unwrap_or(now).clamp(0, now.max(0)) as u64;
    let issuers: Vec<CertificateDer> = signed.certs.iter().filter(|c| *c != own).map(|c| CertificateDer::from(c.as_slice())).collect();
    let issued_by = |roots: &[rustls_pki_types::TrustAnchor<'_>]| {
        cert.verify_for_usage(
            ec::all_verifiers(),
            roots,
            &issuers,
            UnixTime::since_unix_epoch(std::time::Duration::from_secs(at)),
            if usage == EKU_STAMP { webpki::KeyUsage::required(usage) } else { webpki::KeyUsage::required_if_present(usage) },
            None,
            None,
        )
        .map(|_| ())
    };
    out.reason = match issued_by(roots) {
        Err(webpki::Error::CertExpired { .. } | webpki::Error::CertNotValidYet { .. }) => Some("expired"),
        Err(e) => {
            tracing::debug!("[smime] issuer not verified: {e:?}");
            Some("issuer")
        }
        Ok(_) if !matches_from => Some("address"),
        Ok(_) => None,
    };
    if out.reason == Some("issuer") && matches_from {
        // A certificate that stands for itself has no issuer to verify it by, only its dates.
        let vouches = |by: &Vec<u8>| match by == own {
            true if (info.not_before..=info.not_after).contains(&(at as i64)) => Ok(()),
            true => Err("expired"),
            // Not a person's own certificate: one the user trusts must not vouch for others.
            false if is_issuer(by) => issued_by(&anchors(&[by])).map_err(|_| "issuer"),
            false => Err("issuer"),
        };
        let domain = issuers::domain_of(from);
        let top = chain_of(own, &signed.certs).pop()?;
        if issuers::for_domain(&trusted(), domain).iter().any(|c| vouches(c).is_ok()) {
            out.reason = None;
        } else {
            match vouches(&top) {
                Ok(()) => out.trust = issuers::offer(&top, own, domain),
                Err(why) => out.reason = Some(why),
            }
        }
    }
    if out.reason.is_none() {
        out.state = "valid";
        out.cert = Some(own.clone());
        out.chain = chain_of(own, &signed.certs).iter().map(|c| B64.encode(c)).collect();
    }
    Some(out)
}

fn is_issuer(cert: &[u8]) -> bool {
    X509Certificate::from_der(cert).is_ok_and(|(_, c)| c.is_ca())
}

/// The checks that fit a signature algorithm and digest (an elliptic curve one does not name its
/// curve, so each is tried). `None`: not one that is accepted.
fn verifier(alg: &[Node], digest: Hash) -> Option<Vec<&'static dyn rustls_pki_types::SignatureVerificationAlgorithm>> {
    use webpki::ring::*;
    let oid = alg.first()?.body;
    // The algorithm may name its own digest (sha256WithRSAEncryption), and it must be the same.
    let same = |h: Hash| (h == digest).then_some(());
    if oid == OID_RSA_PSS {
        // Only a salt as long as the digest is checked here, which is what mail clients write.
        // Another length must read as not checked, never as a changed message.
        let salt = alg.get(1)?.children()?.iter().find(|n| n.tag == 0xa2).and_then(|n| read(n.body)).map(|(n, _)| n.body.to_vec());
        (salt? == [digest.digest(b"").len() as u8]).then_some(())?;
        return Some(vec![match digest {
            Hash::Sha256 => RSA_PSS_2048_8192_SHA256_LEGACY_KEY,
            Hash::Sha384 => RSA_PSS_2048_8192_SHA384_LEGACY_KEY,
            Hash::Sha512 => RSA_PSS_2048_8192_SHA512_LEGACY_KEY,
            Hash::Sha1 => return None,
        }]);
    }
    if let Some(rest) = oid.strip_prefix(OID_PKCS1_PREFIX) {
        match rest {
            [1] => {}
            [11] => same(Hash::Sha256)?,
            [12] => same(Hash::Sha384)?,
            [13] => same(Hash::Sha512)?,
            _ => return None,
        }
        return Some(vec![match digest {
            Hash::Sha256 => RSA_PKCS1_2048_8192_SHA256,
            Hash::Sha384 => RSA_PKCS1_2048_8192_SHA384,
            Hash::Sha512 => RSA_PKCS1_2048_8192_SHA512,
            Hash::Sha1 => return None,
        }]);
    }
    if oid == OID_ED25519 {
        return Some(vec![ED25519]);
    }
    oid.starts_with(OID_ECDSA_PREFIX).then_some(())?;
    let mut fit = match digest {
        Hash::Sha256 => vec![ECDSA_P256_SHA256, ECDSA_P384_SHA256],
        Hash::Sha384 => vec![ECDSA_P256_SHA384, ECDSA_P384_SHA384],
        Hash::Sha512 => vec![],
        Hash::Sha1 => return None,
    };
    fit.extend(ec::verifiers(digest));
    Some(fit)
}

/// A UTCTime or GeneralizedTime as Unix seconds.
fn time(tag: u8, body: &[u8]) -> Option<i64> {
    let text = std::str::from_utf8(body).ok()?.strip_suffix('Z')?;
    let text = match tag {
        0x17 => format!("{}{text}", if text.get(..2)?.parse::<u8>().ok()? < 50 { "20" } else { "19" }),
        0x18 => text.split('.').next()?.to_string(),
        _ => return None,
    };
    chrono::NaiveDateTime::parse_from_str(&text, "%Y%m%d%H%M%S").ok().map(|t| t.and_utc().timestamp())
}

/// The issuers Mozilla trusts for mail (`scripts/smime-roots.mjs`).
fn roots() -> &'static [rustls_pki_types::TrustAnchor<'static>] {
    static ROOTS: std::sync::OnceLock<Vec<rustls_pki_types::TrustAnchor<'static>>> = std::sync::OnceLock::new();
    ROOTS.get_or_init(|| anchors(&read_all(include_bytes!("../../assets/smime-roots.der")).unwrap_or_default().iter().map(|n| n.raw).collect::<Vec<_>>()))
}

fn anchors(certs: &[&[u8]]) -> Vec<rustls_pki_types::TrustAnchor<'static>> {
    certs
        .iter()
        .filter_map(|c| webpki::anchor_from_trusted_cert(&rustls_pki_types::CertificateDer::from(*c)).ok().map(|a| a.to_owned()))
        .collect()
}

// ── Signing and encrypting ──────────────────────────────────────────────────

/// `raw` (a built message, CRLF, its body 7-bit as `smtp::build_mime` writes it) signed with `sign`
/// and encrypted to the certificates in `encrypt_to`, whichever is asked. The headers outside the
/// body, the recipients among them, stay readable: S/MIME does not hide them. An encrypted mail
/// carries them inside too, and with `hide_subject` the subject is only there. The caller adds the
/// sender's own certificate to `encrypt_to`, or the Sent copy is unreadable.
// shortcut: a client that does not know RFC 9788 shows `[...]` and nothing of the real subject; repeat
// it at the top of the text (its `hp-legacy-display`) if people who hide it ask for that.
pub fn seal(raw: &[u8], sign: Option<&StoredIdentity>, encrypt_to: &[Vec<u8>], hide_subject: bool, now: i64) -> Result<Vec<u8>, String> {
    let shown = match hide_subject && !encrypt_to.is_empty() {
        true => fields(raw).into_iter().flat_map(|(n, f)| if n == "subject" { format!("Subject: {HIDDEN_SUBJECT}\r\n").into_bytes() } else { f }).chain(*b"\r\n").chain(body_of(raw).iter().copied()).collect(),
        false => raw.to_vec(),
    };
    let mut entity = if encrypt_to.is_empty() { content_headers(raw) } else { headers_inside(raw, &shown) };
    let raw = shown.as_slice();
    entity.extend_from_slice(b"\r\n");
    entity.extend_from_slice(body_of(raw));
    if let Some(id) = sign {
        entity = signed_entity(&crlf(&entity), id, now)?;
    }
    if !encrypt_to.is_empty() {
        entity = encrypted_entity(&entity, encrypt_to)?;
    }
    Ok(with_entity(raw, &entity))
}

/// The headers of the part an encrypted mail holds: `raw`'s own ones for readers, what each says
/// outside (`shown`), and the Content-* ones, marked as RFC 9788 asks.
fn headers_inside(raw: &[u8], shown: &[u8]) -> Vec<u8> {
    let listed = |raw: &[u8]| fields(raw).into_iter().filter(|(n, _)| INSIDE.contains(&n.as_str())).map(|(_, f)| f);
    let mut out: Vec<u8> = listed(raw).flatten().collect();
    for field in listed(shown) {
        out.extend_from_slice(b"HP-Outer: ");
        out.extend(field);
    }
    let mut content = fields(&content_headers(raw));
    if !content.iter().any(|(n, _)| n == "content-type") {
        content.push(("content-type".into(), b"Content-Type: text/plain; charset=us-ascii\r\n".to_vec()));
    }
    for (name, field) in content {
        match name.as_str() {
            "content-type" => {
                out.extend_from_slice(field.trim_ascii_end());
                out.extend_from_slice(b";\r\n hp=\"cipher\"\r\n");
            }
            _ => out.extend(field),
        }
    }
    out
}

/// The Content-* headers of `raw`: the ones that go inside with the body.
fn content_headers(raw: &[u8]) -> Vec<u8> {
    fields(raw).into_iter().filter(|(n, _)| n.starts_with("content-")).flat_map(|(_, f)| f).collect()
}

fn base64_lines(data: &[u8]) -> String {
    let text = B64.encode(data);
    let mut out = String::with_capacity(text.len() + text.len() / 38 + 2);
    for line in text.as_bytes().chunks(76) {
        out.push_str(std::str::from_utf8(line).unwrap_or_default());
        out.push_str("\r\n");
    }
    out
}

fn algorithm(oid: &[u8]) -> Vec<u8> {
    tlv(SEQUENCE, &[&tlv(OID, &[oid]), &[5, 0]])
}

/// IssuerAndSerialNumber.
fn cert_id(der: &[u8]) -> Result<Vec<u8>, String> {
    let (_, cert) = X509Certificate::from_der(der).map_err(|e| failed(E_NOT_A_CERT, e))?;
    Ok(tlv(SEQUENCE, &[cert.issuer().as_raw(), &tlv(INTEGER, &[cert.raw_serial()])]))
}

fn wrap_content(oid: &[u8], content: &[u8]) -> Vec<u8> {
    tlv(SEQUENCE, &[&tlv(OID, &[oid]), &tlv(0xa0, &[content])])
}

fn set_of(mut items: Vec<Vec<u8>>) -> Vec<u8> {
    items.sort();
    items.concat()
}

/// `entity` in a `multipart/signed` with its signature, so a reader without S/MIME still shows it.
fn signed_entity(entity: &[u8], id: &StoredIdentity, now: i64) -> Result<Vec<u8>, String> {
    let certs = id.der()?;
    let key = id.private()?;
    let hash = key.digest();
    let (hash_oid, micalg) = if hash == Hash::Sha512 { (OID_SHA512, "sha-512") } else { (OID_SHA256, "sha-256") };
    let own = certs.first().ok_or(E_NOT_A_CERT)?;
    let signed_at = chrono::DateTime::from_timestamp(now, 0).ok_or(E_SIGN)?.format("%y%m%d%H%M%SZ").to_string();
    let attribute = |oid: &[u8], value: &[u8]| tlv(SEQUENCE, &[&tlv(OID, &[oid]), &tlv(SET, &[value])]);
    let attributes = set_of(vec![
        attribute(OID_CONTENT_TYPE, &tlv(OID, &[OID_DATA])),
        attribute(OID_SIGNING_TIME, &tlv(0x17, &[signed_at.as_bytes()])),
        attribute(OID_MESSAGE_DIGEST, &tlv(OCTETS, &[&hash.digest(entity)])),
    ]);
    let (signed_with, signature) = key.sign(&hash.digest(&tlv(SET, &[&attributes])))?;
    let signer = tlv(SEQUENCE, &[
        &[INTEGER, 1, 1],
        &cert_id(own)?,
        &algorithm(hash_oid),
        &tlv(0xa0, &[&attributes]),
        &signed_with,
        &tlv(OCTETS, &[&signature]),
    ]);
    let blob = wrap_content(OID_SIGNED, &tlv(SEQUENCE, &[
        &[INTEGER, 1, 1],
        &tlv(SET, &[&algorithm(hash_oid)]),
        &tlv(SEQUENCE, &[&tlv(OID, &[OID_DATA])]),
        &tlv(0xa0, &[&set_of(certs.clone())]),
        &tlv(SET, &[&signer]),
    ]));
    let boundary = format!("mv-smime-{}", uuid::Uuid::new_v4().simple());
    let mut out = format!(
        "Content-Type: multipart/signed; protocol=\"application/pkcs7-signature\";\r\n micalg={micalg}; boundary=\"{boundary}\"\r\n\r\n--{boundary}\r\n"
    )
    .into_bytes();
    out.extend_from_slice(entity);
    out.extend_from_slice(
        format!(
            "\r\n--{boundary}\r\nContent-Type: application/pkcs7-signature; name=\"smime.p7s\"\r\nContent-Transfer-Encoding: base64\r\n\
             Content-Disposition: attachment; filename=\"smime.p7s\"\r\n\r\n{}--{boundary}--\r\n",
            base64_lines(&blob)
        )
        .as_bytes(),
    );
    Ok(out)
}

/// `entity` encrypted to every certificate in `to` with AES-256-CBC, which every client reads.
fn encrypted_entity(entity: &[u8], to: &[Vec<u8>]) -> Result<Vec<u8>, String> {
    use cbc::cipher::{block_padding::Pkcs7, BlockModeEncrypt, KeyIvInit};
    let key: [u8; 32] = rand10::random();
    let iv: [u8; 16] = rand10::random();
    let mut recipients = Vec::new();
    for cert in to {
        recipients.push(public_key(cert)?.recipient(&cert_id(cert)?, &key)?);
    }
    let ciphertext = cbc::Encryptor::<aes::Aes256>::new(&key.into(), &iv.into()).encrypt_padded_vec::<Pkcs7>(entity);
    let agreed = recipients.iter().any(|r| r[0] == 0xa1);
    let blob = wrap_content(OID_ENVELOPED, &tlv(SEQUENCE, &[
        &[INTEGER, 1, if agreed { 2 } else { 0 }],
        &tlv(SET, &[&set_of(recipients)]),
        &tlv(SEQUENCE, &[
            &tlv(OID, &[OID_DATA]),
            &tlv(SEQUENCE, &[&tlv(OID, &[OID_AES256_CBC]), &tlv(OCTETS, &[&iv])]),
            &tlv(0x80, &[&ciphertext]),
        ]),
    ]));
    Ok(format!(
        "Content-Type: application/pkcs7-mime; smime-type=enveloped-data; name=\"smime.p7m\"\r\nContent-Transfer-Encoding: base64\r\n\
         Content-Disposition: attachment; filename=\"smime.p7m\"\r\n\r\n{}",
        base64_lines(&blob)
    )
    .into_bytes())
}

#[cfg(test)]
mod smime_tests;
