//! The recovery code and the seal key it starts.
//!
//! Every log line is sealed with a key that is replaced after the line and then overwritten, so
//! whoever takes the computer over later cannot write earlier lines again. The recovery code is the
//! only thing that can bring the first key back, and with it every seal can be checked.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub type Key = Zeroizing<[u8; 32]>;

/// Crockford's alphabet: no I, L, O or U, which are read as something else on paper.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const GROUPS: usize = 8;

/// A new recovery code: 160 random bits as `XXXX-XXXX-...`, eight groups.
pub fn new_code() -> String {
    let mut bytes = Zeroizing::new([0u8; GROUPS * 4]);
    rand::rng().fill_bytes(bytes.as_mut());
    let letters: Vec<u8> = bytes.iter().map(|b| ALPHABET[(b & 31) as usize]).collect();
    letters.chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-")
}

/// `typed` the way [`new_code`] wrote it: any case, any spacing, and the letters people mix up.
/// `None` when it cannot be a code.
pub fn read_code(typed: &str) -> Option<String> {
    let mut letters = String::new();
    for c in typed.chars().filter(|c| !c.is_whitespace() && *c != '-') {
        let c = match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            c => c,
        };
        if !c.is_ascii() || !ALPHABET.contains(&(c as u8)) {
            return None;
        }
        letters.push(c);
    }
    (letters.len() == GROUPS * 4).then(|| letters.as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-"))
}

fn hmac(key: &[u8], data: &[&[u8]]) -> [u8; 32] {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    for part in data {
        mac.update(part);
    }
    mac.finalize().into_bytes().into()
}

/// The seal key `code` starts with. `salt` is written in the log line that starts it.
pub fn first_key(code: &str, salt: &str) -> Key {
    Zeroizing::new(hmac(code.as_bytes(), &[b"mailvault records seal\0", salt.as_bytes()]))
}

pub fn random_key() -> Key {
    let mut key = Zeroizing::new([0u8; 32]);
    rand::rng().fill_bytes(key.as_mut());
    key
}

pub fn seal(key: &Key, hash: &str) -> String {
    hex(&hmac(key.as_ref(), &[b"line\0", hash.as_bytes()]))
}

/// The key for the next line. There is no way back from it.
pub fn next(key: &Key) -> Key {
    Zeroizing::new(hmac(key.as_ref(), &[b"next\0"]))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

pub fn encode(key: &Key) -> String {
    B64.encode(key.as_ref())
}

pub fn decode(text: &str) -> Option<Key> {
    Some(Zeroizing::new(B64.decode(text).ok()?.try_into().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_survives_being_written_down() {
        let code = new_code();
        assert_eq!((code.len(), code.matches('-').count()), (39, 7), "{code}");
        assert_ne!(code, new_code());
        assert_eq!(read_code(&code).as_ref(), Some(&code));
        assert_eq!(read_code(&code.to_lowercase().replace('-', " ")).as_ref(), Some(&code));
        assert_eq!(read_code("oooo-iiii-llll-0000-0000-0000-0000-0000").as_deref(), Some("0000-1111-1111-0000-0000-0000-0000-0000"));
        assert_eq!(read_code(&code[..38]), None);
        assert_eq!(read_code(&code.replace('-', "é")), None);
    }

    #[test]
    fn a_later_key_says_nothing_about_an_earlier_line() {
        let first = first_key("code", "salt");
        let second = next(&first);
        assert_ne!(seal(&first, "h"), seal(&second, "h"));
        assert_ne!(*first, *first_key("code", "other"));
        assert_eq!(*decode(&encode(&second)).unwrap(), *second);
    }
}
