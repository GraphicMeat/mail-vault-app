//! Password protection: each archived mail is encrypted as its own file.
//!
//! An archive has one OpenPGP key pair. The public half encrypts new mail, so a backup never asks
//! for the password. The secret half is kept beside the mail twice, once locked with the password
//! and once with the recovery code, so GnuPG or another OpenPGP program can open the archive
//! without MailVault (`READ ME.txt` says how).
//!
//! An encrypted mail is an ordinary PGP/MIME `.eml` whose encrypted part is the whole original
//! message, byte for byte. Outside it stand only the date, the original's size, and hashes of it and
//! of its Message-ID, which the backup needs to compare a copy without the password.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use pgp::composed::{ArmorOptions, Deserializable, EncryptionCaps, KeyType, MessageBuilder, SecretKeyParamsBuilder, SignedPublicKey, SignedSecretKey, SubkeyParamsBuilder};
use pgp::crypto::{ecc_curve::ECCCurve, sym::SymmetricKeyAlgorithm};
use pgp::types::{CompressionAlgorithm, KeyDetails, Password};

use super::seal::sha256;
use crate::pgp::StoredKey;

pub const E_KEY: &str = "E_RECORDS_KEY: The archive's key could not be read";
pub const E_PASSWORD: &str = "E_RECORDS_PASSWORD: The password does not open this archive";
const MARK: &str = "X-MailVault-Archive";
const SIZE: &str = "X-MailVault-Size";
const HASH: &str = "X-MailVault-SHA256";
/// The hash of the Message-ID: a folder move compares it, and the id itself names the sender's server.
const ID: &str = "X-MailVault-ID-SHA256";

fn failed(code: &str, detail: impl std::fmt::Display) -> String {
    tracing::debug!("[records] {code}: {detail}");
    code.to_string()
}

fn armored(key: &SignedSecretKey) -> Result<String, String> {
    key.to_armored_string(ArmorOptions::default()).map_err(|e| failed(E_KEY, e))
}

/// `key` (not locked) locked with `password`.
fn locked(key: &SignedSecretKey, password: &str) -> Result<String, String> {
    let mut key = key.clone();
    let mut rng = rand10::rng();
    let pw = Password::from(password);
    key.primary_key.set_password(&mut rng, &pw).map_err(|e| failed(E_KEY, e))?;
    for sub in &mut key.secret_subkeys {
        sub.key.set_password(&mut rng, &pw).map_err(|e| failed(E_KEY, e))?;
    }
    armored(&key)
}

/// An archive's key pair, armored.
pub struct Pair {
    pub public: String,
    pub by_password: String,
    pub by_code: String,
}

/// A new key pair, its secret half locked with `password` and again with the recovery `code`.
pub fn generate(email: &str, password: &str, code: &str) -> Result<Pair, String> {
    let sub = SubkeyParamsBuilder::default()
        .key_type(KeyType::ECDH(ECCCurve::Curve25519Legacy))
        .can_encrypt(EncryptionCaps::All)
        .build()
        .map_err(|e| failed(E_KEY, e))?;
    let key = SecretKeyParamsBuilder::default()
        .key_type(KeyType::Ed25519Legacy)
        .can_certify(true)
        .can_sign(true)
        .primary_user_id(format!("MailVault records archive <{email}>"))
        .subkeys(vec![sub])
        .build()
        .map_err(|e| failed(E_KEY, e))?
        .generate(&mut rand10::rng())
        .map_err(|e| failed(E_KEY, e))?;
    let public = key.to_public_key().to_armored_string(ArmorOptions::default()).map_err(|e| failed(E_KEY, e))?;
    Ok(Pair { public, by_password: locked(&key, password)?, by_code: locked(&key, code)? })
}

/// The secret key in `armored`, unlocked with `secret` (the password or the recovery code).
pub fn unlock(armored_key: &str, secret: &str) -> Result<StoredKey, String> {
    let stored = StoredKey { armored: armored_key.to_string(), passphrase: secret.to_string() };
    crate::pgp::validate(&stored).map_err(|_| E_PASSWORD.to_string())?;
    Ok(stored)
}

/// The same secret key locked with `new` in place of `key`'s own password.
pub fn relock(key: &StoredKey, new: &str) -> Result<String, String> {
    let mut open = SignedSecretKey::from_string(key.armored.trim()).map(|(k, _)| k).map_err(|e| failed(E_KEY, e))?;
    let pw = Password::from(key.passphrase.as_str());
    open.primary_key.remove_password(&pw).map_err(|_| E_PASSWORD)?;
    for sub in &mut open.secret_subkeys {
        sub.key.remove_password(&pw).map_err(|_| E_PASSWORD)?;
    }
    locked(&open, new)
}

pub fn fingerprint(public: &str) -> Option<String> {
    SignedPublicKey::from_string(public.trim()).ok().map(|(k, _)| format!("{:X}", k.fingerprint()))
}

fn encrypt(public: &SignedPublicKey, plain: &[u8]) -> Result<String, String> {
    let mut rng = rand10::rng();
    let to = public.public_subkeys.first().ok_or(E_KEY)?;
    // Version 1 of the packet, which every GnuPG in use can read.
    let mut builder = MessageBuilder::from_bytes("", plain.to_vec()).seipd_v1(&mut rng, SymmetricKeyAlgorithm::AES256);
    builder.compression(CompressionAlgorithm::ZLIB);
    builder.encrypt_to_key(&mut rng, &to.key).map_err(|e| failed(E_KEY, e))?;
    builder.to_armored_string(&mut rng, ArmorOptions::default()).map_err(|e| failed(E_KEY, e))
}

fn boundary(hash: &str) -> String {
    format!("mailvault-{}", hash.get(..24).unwrap_or_default())
}

/// How the file of the mail with this hash ends. One that does not is not whole.
pub fn last_line(hash: &str) -> String {
    format!("--{}--\r\n", boundary(hash))
}

/// Encrypts to one archive's public key.
pub struct Lock(SignedPublicKey);

impl Lock {
    pub fn new(public: &str) -> Result<Lock, String> {
        SignedPublicKey::from_string(public.trim()).map(|(k, _)| Lock(k)).map_err(|e| failed(E_KEY, e))
    }

    /// `raw` as the encrypted `.eml` the archive keeps.
    pub fn wrap(&self, raw: &[u8]) -> Result<Vec<u8>, String> {
        let hash = sha256(raw);
        let date = mailparse::parse_headers(raw).ok().and_then(|(h, _)| h.iter().find(|h| h.get_key().eq_ignore_ascii_case("Date")).map(|h| h.get_value()));
        let date = date.filter(|d| !d.contains(['\r', '\n'])).map(|d| format!("Date: {d}\r\n")).unwrap_or_default();
        let id = crate::maildir::message_id_in(raw).map(|id| format!("{ID}: {}\r\n", sha256(id.as_bytes()))).unwrap_or_default();
        let (boundary, last) = (boundary(&hash), last_line(&hash));
        Ok(format!(
            "{MARK}: 1\r\n{SIZE}: {}\r\n{HASH}: {hash}\r\n{id}{date}Subject: Encrypted mail in a MailVault archive\r\nMIME-Version: 1.0\r\n\
             Content-Type: multipart/encrypted; protocol=\"application/pgp-encrypted\"; boundary=\"{boundary}\"\r\n\r\n\
             --{boundary}\r\nContent-Type: application/pgp-encrypted\r\n\r\nVersion: 1\r\n\r\n\
             --{boundary}\r\nContent-Type: application/octet-stream; name=\"mail.asc\"\r\n\r\n{}\r\n{last}",
            raw.len(),
            encrypt(&self.0, raw)?.replace("\r\n", "\n").trim_end().replace('\n', "\r\n"),
        )
        .into_bytes())
    }

    pub fn wrap_secret(&self, secret: &[u8]) -> Result<String, String> {
        encrypt(&self.0, B64.encode(secret).as_bytes())
    }
}

/// What stands outside an encrypted mail about the original.
#[derive(Debug, Clone, PartialEq)]
pub struct Outside {
    pub size: u64,
    pub sha256: String,
    /// Of the Message-ID, when it has one.
    pub id_sha256: Option<String>,
}

/// `None` when `raw` is not a mail [`Lock::wrap`] made. Reads the first headers only.
pub fn outside(raw: &[u8]) -> Option<Outside> {
    let head = std::str::from_utf8(raw.get(..raw.len().min(400))?.split(|b| *b >= 0x80).next()?).ok()?;
    let mut lines = head.split("\r\n");
    let mut value = |name: &str| lines.next()?.strip_prefix(name)?.strip_prefix(": ");
    value(MARK)?;
    Some(Outside { size: value(SIZE)?.parse().ok()?, sha256: value(HASH)?.to_string(), id_sha256: value(ID).map(str::to_string) })
}

/// The original message, byte for byte. Refused when it is not the one the file says it is.
pub fn unwrap(raw: &[u8], key: &StoredKey) -> Result<Vec<u8>, String> {
    let outside = outside(raw).ok_or(crate::pgp::E_NOT_ENCRYPTED)?;
    let plain = crate::pgp::open_whole(raw, key)?;
    if sha256(&plain) != outside.sha256 {
        return Err(crate::pgp::E_DAMAGED.to_string());
    }
    Ok(plain)
}

pub fn unwrap_secret(armored: &str, key: &StoredKey) -> Result<Vec<u8>, String> {
    let (data, _) = crate::pgp::open(armored.as_bytes(), std::slice::from_ref(key))?;
    B64.decode(data).map_err(|e| failed(E_KEY, e))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAIL: &[u8] = b"Date: Tue, 1 Dec 2026 10:00:00 +0000\nMessage-ID: <rechnung@x.test>\nSubject: Rechnung \xe4\r\n\r\nbare\nline and \x00\xff bytes, no end";

    #[test]
    fn a_mail_comes_out_as_it_went_in_with_the_password_or_the_code() {
        let pair = generate("a@x.test", "geheim", "CODE").unwrap();
        let lock = Lock::new(&pair.public).unwrap();
        let file = lock.wrap(MAIL).unwrap();
        assert_eq!(outside(&file).unwrap(), Outside { size: MAIL.len() as u64, sha256: sha256(MAIL), id_sha256: Some(sha256(b"rechnung@x.test")) });
        assert!(!String::from_utf8_lossy(&file).to_lowercase().contains("rechnung"));
        assert!(crate::pgp::is_encrypted(&file), "mail programs take it for PGP mail");

        let key = unlock(&pair.by_password, "geheim").unwrap();
        assert_eq!(unwrap(&file, &key).unwrap(), MAIL);
        assert_eq!(unwrap(&file, &unlock(&pair.by_code, "CODE").unwrap()).unwrap(), MAIL);
        assert_eq!(unlock(&pair.by_password, "falsch").err().unwrap(), E_PASSWORD);

        let changed = unlock(&relock(&key, "neu").unwrap(), "neu").unwrap();
        assert_eq!(unwrap(&file, &changed).unwrap(), MAIL);
        assert_eq!(unwrap_secret(&lock.wrap_secret(b"\x00k").unwrap(), &key).unwrap(), b"\x00k");
    }

    #[test]
    fn a_mail_somebody_else_encrypted_is_not_taken_for_ours() {
        assert_eq!(outside(MAIL), None);
        assert_eq!(outside(b""), None);
        assert_eq!(outside(b"X-MailVault-Archive: 1\r\nX-MailVault-Size: x\r\n"), None);
    }

    /// The archive must open without MailVault.
    #[test]
    fn gnupg_opens_a_mail_with_the_key_beside_it() {
        use std::process::Command;
        if Command::new("gpg").arg("--version").output().is_err() {
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let pair = generate("a@x.test", "geheim", "CODE").unwrap();
        std::fs::write(home.path().join("key.asc"), &pair.by_password).unwrap();
        std::fs::write(home.path().join("mail.eml"), Lock::new(&pair.public).unwrap().wrap(MAIL).unwrap()).unwrap();
        let gpg = |args: &[&str]| {
            Command::new("gpg").arg("--homedir").arg(home.path()).args(["--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase", "geheim"]).args(args).current_dir(home.path()).output().unwrap()
        };
        let import = gpg(&["--import", "key.asc"]);
        assert!(import.status.success(), "{}", String::from_utf8_lossy(&import.stderr));
        let out = gpg(&["--decrypt", "mail.eml"]);
        assert!(out.stdout == MAIL, "{}", String::from_utf8_lossy(&out.stderr));
        let _ = Command::new("gpgconf").arg("--homedir").arg(home.path()).args(["--kill", "all"]).output();
    }
}
