//! S/MIME on the phone, as desktop has it (`src-daemon/src/handlers/smime.rs`): the user's
//! certificates (secret store entry [`ENTRY`], with their private keys), other people's (core's
//! `smime::contacts`, one file in the data directory), and the step the body path (`body.rs`)
//! runs a fetched message through.
//!
//! A signature covers the message's exact bytes, so a protected message is read whole
//! ([`Backend::raw`]), unlike every other. What was inside an encrypted or opaque-signed one has no
//! server section: its attachments are listed as `sealed-<section>`, and [`sealed`] reads one by opening
//! the message again (OpenPGP mail too). Nothing decrypted is written but the cached body and an
//! attachment the user opened.

use crate::archive::Kept;
use crate::backend::{Backend, FolderRow, RawBody};
use crate::compose::Fields;
use crate::db::{Engine, Shared};
use crate::pgp::{DECRYPTED, LOCKED};
use crate::rpc::{parse, RpcError};
use crate::sync::Fail;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use mailvault_core::clock::now_secs;
use mailvault_core::imap::PartInfo;
use mailvault_core::smime::{self as core_smime, contacts, issuers, prefs, withdrawn, StoredIdentity};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

pub(crate) const ENTRY: &str = "smime_identities";
const SEALED: &str = "sealed-";
/// Largest certificate file an import reads, base64.
const MAX_FILE: usize = 1024 * 1024;
/// Largest encrypted message opened.
const MAX_ENCRYPTED: u64 = 64 * 1024 * 1024;
/// shortcut: a signed message over 10 MB is shown without its signature state, stream the check if
/// people ask for it.
const MAX_SIGNED: u64 = 10 * 1024 * 1024;

fn internal(e: impl ToString) -> RpcError {
    RpcError::Internal(e.to_string())
}

fn read_ids(shared: &Shared) -> Result<Vec<StoredIdentity>, String> {
    match shared.read_secret(ENTRY, "the S/MIME certificates", "S/MIME")? {
        None => Ok(Vec::new()),
        Some(json) => serde_json::from_str(&json).map_err(|_| "the stored S/MIME certificates could not be read".to_string()),
    }
}

fn change_ids(shared: &Shared, change: impl FnOnce(&mut Vec<StoredIdentity>)) -> Result<(), String> {
    let _one = crate::db::lock(&shared.pgp_keys);
    let mut ids = read_ids(shared)?;
    change(&mut ids);
    if ids.is_empty() {
        return shared.secrets().delete(ENTRY);
    }
    let json = serde_json::to_string(&ids).map_err(|_| "the S/MIME certificates could not be saved".to_string())?;
    shared.secrets().set(ENTRY, &json)
}

fn dir(shared: &Shared) -> Result<&Path, String> {
    shared.data_dir().ok_or_else(|| "no data directory".to_string())
}

/// What a message is protected with when it is built.
pub(crate) fn keys(shared: &Shared) -> Result<contacts::Keys, String> {
    contacts::Keys::load(read_ids(shared)?, dir(shared)?)
}

fn listing(shared: &Shared) -> Result<Value, RpcError> {
    contacts::listing(&read_ids(shared).map_err(internal)?, dir(shared).map_err(internal)?).map_err(internal)
}

/// `mobile.smime.list {}` -> `{identities, contacts, issuers, prefs}`, `prefs` `{hideSubject,
/// checkWithdrawn}`, the first two `[{fingerprint, name,
/// emails, issuer, notBefore, notAfter, canSign, canEncrypt}]`, the last `[{fingerprint, name,
/// domain, notAfter}]`. Never a key.
pub(crate) fn list(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    listing(engine.shared())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportParams {
    /// The file's bytes, base64.
    file: String,
    #[serde(default)]
    password: String,
}

impl ImportParams {
    fn bytes(&self) -> Result<Vec<u8>, RpcError> {
        if self.file.len() > MAX_FILE {
            return Err(RpcError::Invalid("the file is too large".into()));
        }
        B64.decode(&self.file).map_err(|_| RpcError::Invalid("not base64".into()))
    }
}

/// `mobile.smime.importIdentity {file, password}` -> [`list`]'s reply. `INVALID` with
/// core's reason for a wrong password or a file that is not a certificate with its key. Bodies no
/// certificate could open are dropped, so the next open decrypts them.
pub(crate) fn import_identity(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ImportParams = parse(params)?;
    let new = core_smime::import_p12(&p.bytes()?, &p.password).map_err(RpcError::Invalid)?;
    let shared = engine.shared();
    change_ids(shared, |ids| {
        for identity in new {
            ids.retain(|i| i.certs.first() != identity.certs.first());
            ids.push(identity);
        }
    })
    .map_err(internal)?;
    if let Err(e) = crate::pgp::forget_bodies(shared, "instr(parts_json, '\"encrypted\":\"locked\"') > 0") {
        shared.log(&format!("[smime] locked bodies not dropped: {e}"));
    }
    listing(shared)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveParams {
    fingerprint: String,
}

/// `mobile.smime.removeIdentity {fingerprint}` -> [`list`]'s reply. Bodies already decrypted stay.
pub(crate) fn remove_identity(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: RemoveParams = parse(params)?;
    change_ids(engine.shared(), |ids| ids.retain(|i| i.info().map_or(true, |info| info.fingerprint != p.fingerprint))).map_err(internal)?;
    listing(engine.shared())
}

/// `mobile.smime.importContact {file}` -> [`list`]'s reply.
pub(crate) fn import_contact(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ImportParams = parse(params)?;
    let cert = core_smime::import_cert(&p.bytes()?).map_err(RpcError::Invalid)?;
    contacts::add(dir(engine.shared()).map_err(internal)?, cert).map_err(internal)?;
    listing(engine.shared())
}

/// `mobile.smime.removeContact {fingerprint}` -> [`list`]'s reply.
pub(crate) fn remove_contact(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: RemoveParams = parse(params)?;
    contacts::remove(dir(engine.shared()).map_err(internal)?, &p.fingerprint).map_err(internal)?;
    listing(engine.shared())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrustParams {
    /// DER, base64, as a signature's `trust` gives it.
    issuer: String,
    signer: String,
    domain: String,
}

/// `mobile.smime.trustIssuer {issuer, signer, domain}` -> [`list`]'s reply. Bodies kept with the old verdict
/// are dropped, so the next open checks them again.
pub(crate) fn trust_issuer(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: TrustParams = parse(params)?;
    let shared = engine.shared();
    issuers::trust(dir(shared).map_err(internal)?, p.issuer, &p.signer, &p.domain).map_err(RpcError::Invalid)?;
    crate::pgp::forget_bodies(shared, "instr(parts_json, '\"reason\":\"issuer\"') > 0").map_err(internal)?;
    listing(shared)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DistrustParams {
    fingerprint: String,
    domain: String,
}

/// `mobile.smime.distrustIssuer {fingerprint, domain}` -> [`list`]'s reply.
pub(crate) fn distrust_issuer(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: DistrustParams = parse(params)?;
    let shared = engine.shared();
    issuers::distrust(dir(shared).map_err(internal)?, &p.fingerprint, &p.domain).map_err(internal)?;
    crate::pgp::forget_bodies(shared, "instr(parts_json, '\"state\":\"valid\"') > 0").map_err(internal)?;
    listing(shared)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrefsParams {
    hide_subject: bool,
    check_withdrawn: bool,
}

/// `mobile.smime.setPrefs {hideSubject, checkWithdrawn}` -> [`list`]'s reply.
pub(crate) fn set_prefs(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: PrefsParams = parse(params)?;
    let to = prefs::Prefs { hide_subject: p.hide_subject, check_withdrawn: p.check_withdrawn };
    prefs::save(dir(engine.shared()).map_err(internal)?, to).map_err(internal)?;
    listing(engine.shared())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WithdrawnParams {
    /// DER, base64, as a signature's `chain` gives it.
    chain: Vec<String>,
}

/// `mobile.smime.withdrawn {chain}` -> `{state: "off" | "good" | "withdrawn" | "unknown", at?}`.
pub(crate) fn is_withdrawn(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: WithdrawnParams = parse(params)?;
    let dir = dir(engine.shared()).map_err(internal)?;
    Ok(json!(withdrawn::check(dir, &p.chain, now_secs(), |url| crate::net::block_on(withdrawn::download(url)))))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckParams {
    from: String,
    to: Vec<String>,
}

/// `mobile.smime.check {from, to}` -> `{canSign, canEncrypt, missing}`: what compose can offer.
pub(crate) fn check(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: CheckParams = parse(params)?;
    let k = keys(engine.shared()).map_err(internal)?;
    Ok(json!(contacts::offer(&k.ids, &k.contacts, &p.from, &p.to, now_secs())))
}

/// Refuses a send whose protection cannot be given, while compose is still open. The outbox would
/// refuse it too, never send it in clear.
pub(crate) fn check_send(shared: &Shared, fields: &Fields) -> Result<(), RpcError> {
    if !fields.smime.any() {
        return Ok(());
    }
    let k = keys(shared).map_err(internal)?;
    let offer = contacts::offer(&k.ids, &k.contacts, &fields.from, &fields.outgoing(None, Vec::new()).recipients(), now_secs());
    if (fields.smime.sign && !offer.can_sign) || (fields.smime.encrypt && !offer.can_encrypt) {
        return Err(RpcError::Invalid(contacts::E_NO_IDENTITY.into()));
    }
    if fields.smime.encrypt && !offer.missing.is_empty() {
        return Err(RpcError::Invalid(format!("{}: {}", contacts::E_NO_CERT, offer.missing.join(", "))));
    }
    Ok(())
}

fn is_enveloped(p: &PartInfo) -> bool {
    matches!(p.mime.as_str(), "application/pkcs7-mime" | "application/x-pkcs7-mime")
}

/// Whether parts of these types may be an S/MIME message's: worth reading it whole.
pub(crate) fn looks_protected<'a>(mut mimes: impl Iterator<Item = &'a str>) -> bool {
    mimes.any(|m| {
        let m = m.to_ascii_lowercase();
        m.starts_with("application/pkcs7-") || m.starts_with("application/x-pkcs7-") || m == "multipart/signed"
    })
}

/// The S/MIME badge of a body, and whether to ask again on the next open instead of keeping it.
#[derive(Default)]
pub(crate) struct Opened {
    pub badge: Option<Value>,
    pub retry: bool,
}

/// When `raw` (just fetched over `backend`) is S/MIME, decrypts it, checks who signed it, and puts
/// what was inside in its place. The badge is `{encrypted, signature}` as desktop's. A message that
/// could not be read whole stays as it came and is asked for again on the next open.
pub(crate) fn open_body(shared: &Shared, backend: &mut dyn Backend, folder: &FolderRow, uid: u32, raw: &mut RawBody) -> Opened {
    if !looks_protected(raw.parts.iter().map(|p| p.mime.as_str())) {
        return Opened::default();
    }
    let enveloped = raw.parts.iter().any(is_enveloped);
    let size: u64 = raw.parts.iter().map(|p| p.size as u64).sum();
    let nothing = json!({ "encrypted": enveloped.then_some(LOCKED), "signature": null });
    if size > if enveloped { MAX_ENCRYPTED } else { MAX_SIGNED } {
        shared.log(&format!("[smime] {} {uid} is too large to open or check", folder.path));
        return Opened { badge: Some(nothing), retry: false };
    }
    let message = match backend.raw(folder, uid) {
        Ok(Some(m)) => m,
        _ => {
            shared.log(&format!("[smime] {} {uid} could not be read whole", folder.path));
            return Opened { badge: Some(nothing), retry: true };
        }
    };
    if core_smime::kind(&message).is_none() {
        return Opened::default();
    }
    let encrypted = core_smime::is_encrypted(&message);
    let (inner, retry) = match encrypted {
        false => (message.clone(), false),
        true => match read_ids(shared) {
            Err(_) => return Opened { badge: Some(json!({ "encrypted": LOCKED, "signature": null })), retry: true },
            Ok(ids) => match core_smime::decrypt(&message, &ids) {
                Ok(inner) => (inner, false),
                Err(_) => return Opened { badge: Some(json!({ "encrypted": LOCKED, "signature": null })), retry: false },
            },
        },
    };
    let signature = core_smime::verify(&inner, now_secs(), || {
        dir(shared).and_then(issuers::load).unwrap_or_else(|e| {
            shared.log(&format!("[smime] trusted issuers unavailable: {e}"));
            Vec::new()
        })
    });
    if let (Some(cert), Ok(dir)) = (signature.as_ref().and_then(|s| s.cert.clone()), dir(shared)) {
        if let Err(e) = contacts::add(dir, cert) {
            shared.log(&format!("[smime] signer's certificate not kept: {e}"));
        }
    }
    let opaque = core_smime::kind(&inner) == Some(core_smime::Kind::SignedOpaque);
    if encrypted || opaque {
        show(raw, &message, core_smime::unwrap_signed(inner), folder, uid);
    }
    Opened { badge: Some(json!({ "encrypted": encrypted.then_some(DECRYPTED), "signature": signature })), retry }
}

/// The parts of an opened message with their bytes, named as [`sealed`] finds them again.
fn inside(plain: Vec<u8>) -> Result<Kept, Fail> {
    let mut kept = Kept::read(Some(plain))?;
    kept.0.iter_mut().flatten().for_each(|(p, _)| p.section.insert_str(0, SEALED));
    Ok(kept)
}

/// Puts an opened message's text and parts in `raw`'s place; `message` is what it was opened from. `false`: it does not parse.
pub(crate) fn show(raw: &mut RawBody, message: &[u8], plain: Vec<u8>, folder: &FolderRow, uid: u32) -> bool {
    let subject = core_smime::subject_inside(message, &plain);
    match inside(plain).and_then(|mut k| k.body(folder, uid)) {
        Ok(Some(opened)) => {
            *raw = RawBody { subject, ..opened };
            true
        }
        _ => false,
    }
}

/// Whether `section` names an attachment that was inside a protected message.
pub(crate) fn is_sealed(section: &str) -> bool {
    section.strip_prefix(SEALED).is_some_and(|n| crate::attachments::valid_section(n, false))
}

/// The attachments inside message `uid`, opened again, behind the backend's own interface. `None`
/// when the message is gone.
pub(crate) fn sealed(shared: &Shared, backend: &mut dyn Backend, folder: &FolderRow, uid: u32) -> Result<Option<Kept>, Fail> {
    let Some(raw) = backend.raw(folder, uid)? else { return Ok(None) };
    let refused = |e: String| Fail::Code(crate::accounts::Code::Invalid, format!("the message does not open: {e}"));
    let plain = if mailvault_core::pgp::is_encrypted(&raw) {
        mailvault_core::pgp::decrypt(&raw, &crate::pgp::read_keys(shared).map_err(refused)?).map_err(refused)?
    } else if core_smime::is_encrypted(&raw) {
        core_smime::unwrap_signed(core_smime::decrypt(&raw, &read_ids(shared).map_err(refused)?).map_err(refused)?)
    } else {
        core_smime::unwrap_signed(raw)
    };
    inside(plain).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pgp::tests::{body, engine_with};
    use crate::secrets::SecretStore;
    use mock_imap::state::Message;

    macro_rules! fixture {
        ($name:literal) => {
            include_bytes!(concat!("../../src-core/tests/fixtures/smime/", $name))
        };
    }

    fn mail(uid: u32, raw: &[u8]) -> Message {
        Message::new(uid, String::from_utf8(raw.to_vec()).unwrap()).with_internal_ms(crate::compose::now_ms() - 3_600_000)
    }

    fn bob(e: &Engine) -> Value {
        e.rpc("mobile.smime.importIdentity", json!({ "file": B64.encode(fixture!("bob.p12")), "password": "secret" })).unwrap()
    }

    #[test]
    fn certificates_import_list_check_and_remove() {
        let (_server, _tmp, e, secrets, _) = engine_with(vec![]);
        let wrong = e.rpc("mobile.smime.importIdentity", json!({ "file": B64.encode(fixture!("bob.p12")), "password": "nope" })).unwrap_err();
        assert!(wrong.to_string().contains("E_SMIME_PASSWORD") && !wrong.to_string().contains("nope"), "{wrong}");
        assert!(secrets.get(ENTRY).unwrap().is_none());

        bob(&e);
        let listed = bob(&e);
        assert_eq!(listed["identities"].as_array().unwrap().len(), 1, "a second import replaces the first");
        let listed = e.rpc("mobile.smime.importContact", json!({ "file": B64.encode(fixture!("ann.cer")) })).unwrap();
        assert_eq!(listed["contacts"][0]["emails"], json!(["ann@x.test"]));

        let offer = e.rpc("mobile.smime.check", json!({ "from": "bob@x.test", "to": ["Ann <ann@x.test>", "eve@x.test"] })).unwrap();
        assert_eq!(offer, json!({ "canSign": true, "canEncrypt": true, "missing": ["eve@x.test"] }));

        e.rpc("mobile.smime.removeContact", json!({ "fingerprint": listed["contacts"][0]["fingerprint"] })).unwrap();
        let left = e.rpc("mobile.smime.removeIdentity", json!({ "fingerprint": listed["identities"][0]["fingerprint"] })).unwrap();
        assert_eq!(left, json!({ "identities": [], "contacts": [], "issuers": [], "prefs": { "hideSubject": false, "checkWithdrawn": false } }));
        assert!(secrets.get(ENTRY).unwrap().is_none());
    }

    #[test]
    fn an_encrypted_message_opens_locked_then_decrypted_and_stays_readable() {
        let (server, _tmp, e, secrets, account) = engine_with(vec![mail(1, fixture!("enc-cbc.eml")), mail(2, fixture!("signed-enc.eml"))]);
        assert_eq!(body(&e, &account, 1)["smime"], json!({ "encrypted": "locked", "signature": null }));

        bob(&e);
        let open = body(&e, &account, 1);
        assert_eq!(open["smime"]["encrypted"], json!("decrypted"), "{open}");
        assert!(open["html"].as_str().unwrap().contains("4242"), "{open}");
        let both = body(&e, &account, 2);
        assert_eq!(both["smime"]["signature"]["state"], json!("unverified"), "signed, then encrypted: {both}");

        secrets.delete(ENTRY).unwrap();
        let fetches = || server.commands().iter().filter(|c| c.to_uppercase().contains("FETCH")).count();
        let before = fetches();
        assert!(body(&e, &account, 1)["html"].as_str().unwrap().contains("4242"));
        assert_eq!(fetches(), before, "a decrypted body was fetched again");
    }

    #[test]
    fn a_signed_message_says_who_signed_it() {
        let (_server, _tmp, e, _, account) = engine_with(vec![mail(1, fixture!("signed.eml")), mail(2, fixture!("signed-opaque.eml"))]);
        for uid in [1, 2] {
            let v = body(&e, &account, uid);
            assert_eq!(v["smime"]["signature"]["state"], json!("unverified"), "{v}");
            assert_eq!(v["smime"]["signature"]["email"], json!("ann@x.test"));
            assert!(v["html"].as_str().unwrap().contains("4242"), "{v}");
        }
        let state = |e: &Engine| body(e, &account, 1)["smime"]["signature"]["state"].clone();
        let offer = body(&e, &account, 1)["smime"]["signature"]["trust"].clone();
        let listed = e.rpc("mobile.smime.trustIssuer", json!({ "issuer": offer["issuer"], "signer": offer["signer"], "domain": offer["domain"] })).unwrap();
        assert_eq!((&listed["issuers"][0]["domain"], &listed["issuers"][0]["fingerprint"]), (&json!("x.test"), &offer["fingerprint"]));
        assert_eq!(state(&e), json!("valid"), "a body already kept is checked again");
        e.rpc("mobile.smime.distrustIssuer", json!({ "fingerprint": offer["fingerprint"], "domain": "x.test" })).unwrap();
        assert_eq!(state(&e), json!("unverified"));
    }

    #[test]
    fn a_hidden_subject_shows_once_the_mail_is_open() {
        let plain = "From: bob@x.test\r\nTo: bob@x.test\r\nSubject: Salary\r\nMessage-ID: <h@x.test>\r\nContent-Type: text/plain\r\n\r\n4242\r\n";
        let ids = core_smime::import_p12(fixture!("bob.p12"), "secret").unwrap();
        let on = contacts::Protect { sign: false, encrypt: true };
        let keys = contacts::Keys { ids, hide_subject: true, ..Default::default() };
        let sealed = contacts::protect(plain.as_bytes(), on, &keys, "bob@x.test", &["bob@x.test".into()], &[], now_secs()).unwrap();
        let (_server, _tmp, e, _, account) = engine_with(vec![mail(1, &sealed)]);
        let listed = || e.rpc("mobile.messages.page", json!({ "accountId": account, "folder": "INBOX", "limit": 10 })).unwrap()["rows"][0]["subject"].clone();
        assert_eq!(listed(), json!("[...]"));
        assert_eq!(body(&e, &account, 1)["subject"], Value::Null, "still locked");
        bob(&e);
        assert_eq!(body(&e, &account, 1)["subject"], json!("Salary"));
        assert_eq!(body(&e, &account, 1)["subject"], json!("Salary"), "kept with the body");
        assert_eq!(listed(), json!("Salary"));
    }

    #[test]
    fn withdrawn_certificates_are_asked_for_only_when_turned_on() {
        let (_server, _tmp, e, _, _) = engine_with(vec![]);
        let ask = || e.rpc("mobile.smime.withdrawn", json!({ "chain": [] })).unwrap();
        assert_eq!(ask(), json!({ "state": "off" }));
        let listed = e.rpc("mobile.smime.setPrefs", json!({ "hideSubject": false, "checkWithdrawn": true })).unwrap();
        assert_eq!(listed["prefs"], json!({ "hideSubject": false, "checkWithdrawn": true }));
        assert_eq!(ask(), json!({ "state": "unknown" }));
    }

    /// An attachment inside an encrypted message has no section on the server.
    #[test]
    fn an_attachment_inside_an_encrypted_message_downloads() {
        let plain = "From: ann@x.test\r\nTo: bob@x.test\r\nSubject: files\r\nMessage-ID: <f@x.test>\r\nMIME-Version: 1.0\r\n\
            Content-Type: multipart/mixed; boundary=\"m\"\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\nsee file\r\n\
            --m\r\nContent-Type: application/pdf; name=\"a.pdf\"\r\nContent-Disposition: attachment; filename=\"a.pdf\"\r\n\
            Content-Transfer-Encoding: base64\r\n\r\naGVsbG8=\r\n--m--\r\n";
        let ids = core_smime::import_p12(fixture!("bob.p12"), "secret").unwrap();
        let on = contacts::Protect { sign: false, encrypt: true };
        let sealed = contacts::protect(plain.as_bytes(), on, &contacts::Keys { ids, ..Default::default() }, "bob@x.test", &["bob@x.test".into()], &[], now_secs()).unwrap();
        let (_server, _tmp, e, _, account) = engine_with(vec![mail(1, &sealed)]);
        bob(&e);
        let v = body(&e, &account, 1);
        assert_eq!(v["text"].as_str().unwrap().trim(), "see file");
        let part = &v["attachments"][0];
        assert_eq!(part["filename"], json!("a.pdf"), "{v}");
        let key = json!({ "accountId": account, "folder": "INBOX", "uid": 1, "section": part["section"] });
        let job = e.rpc("mobile.attachment.fetch", key.clone()).unwrap()["jobId"].as_u64().unwrap();
        assert!(e.attachments().wait_job(job, std::time::Instant::now() + std::time::Duration::from_secs(20)));
        let path = e.rpc("mobile.attachment.local", key).unwrap()["path"].as_str().unwrap().to_string();
        assert_eq!(std::fs::read(path).unwrap(), b"hello");
    }

    /// What was asked for and cannot be given is refused; nothing is queued in clear.
    #[test]
    fn a_send_that_cannot_be_protected_is_refused() {
        let (_server, _tmp, e, _, account) = engine_with(vec![]);
        let send = |to: &str| {
            e.rpc("mobile.compose.send", json!({ "accountId": account, "to": to, "cc": "", "bcc": "", "subject": "s", "text": "t", "inReplyTo": "", "references": "", "attachments": [], "smime": { "sign": false, "encrypt": true } }))
        };
        assert!(send("ann@x.test").unwrap_err().to_string().contains("E_SMIME_NO_IDENTITY"));
        assert_eq!(e.rpc("mobile.outbox.list", json!({})).unwrap()["items"].as_array().map_or(0, Vec::len), 0);
    }
}
