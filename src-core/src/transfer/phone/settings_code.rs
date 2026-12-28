//! The settings of one MailVault to another as a QR code, without its accounts: from any device
//! that shows it (computer or phone) to any that can scan it. The payload is the transfer file's
//! bundle ([`super::super::bundle`]) with each account cut to its `id` and `email`, so the other
//! side can find the same account there; [`shaped`] is the only way in, so no password or token
//! can travel by it. Sealed and framed like the set-up code, under [`SETTINGS_MAGIC`]: a scanner
//! waiting for one kind of code sees at once that it was shown the other.
//!
//! Never log or put in an error: the password, a bundle or a frame.
use super::frames::{frames, Assembler, CHUNK_BYTES, FRAME_MAGIC, MAX_FRAMES, MAX_FRAME_CHARS};
use super::settings::{deflated_len, strip_data_images, LeftOut, CONTACTS_BUDGET_BYTES, SETTINGS_BUDGET_BYTES};
use super::{check_password, open_json, seal_json, FrameError, PhoneError, MAX_PLAIN_BYTES, SEALED_OVERHEAD};
use crate::transfer::crypto::{self, Params};
use serde_json::{json, Map, Value};

/// The magic of a settings code's frames, as long as the set-up code's.
pub const SETTINGS_MAGIC: &str = "MVQS1";
/// What a bundle may carry beside its accounts.
const PARTS: [&str; 6] = ["accountSettings", "accountOrder", "appSettings", "theme", "appConfig", "aiEndpointKey"];

#[derive(Debug)]
pub struct SettingsQr {
    pub frames: Vec<String>,
    /// What the code had no room for.
    pub left_out: Vec<LeftOut>,
}

/// `bundle` as it travels: each account's `id` and `email` only, and the known parts.
fn shaped(bundle: &Value) -> Value {
    let accounts: Vec<Value> = bundle["accounts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| Some(json!({ "id": a["id"].as_str()?, "email": a["email"].as_str()? })))
        .collect();
    let mut out = Map::from_iter([("formatVersion".to_string(), json!(1)), ("accounts".to_string(), json!(accounts))]);
    for part in PARTS {
        if let Some(v) = bundle.get(part).filter(|v| !v.is_null()) {
            out.insert(part.to_string(), v.clone());
        }
    }
    Value::Object(out)
}

fn drop_contacts(b: &mut Value) -> bool {
    b.get_mut("appConfig").and_then(Value::as_object_mut).and_then(|c| c.remove("contacts")).is_some_and(|c| !c.is_null())
}

fn bare(html: Option<&mut Value>) -> bool {
    let Some(Value::String(html)) = html else { return false };
    let stripped = strip_data_images(html);
    let cut = stripped != *html;
    *html = stripped;
    cut
}

/// The pictures: the accounts' own, those inside signatures, and the export brand's.
fn drop_pictures(b: &mut Value) -> bool {
    let mut cut = false;
    if let Some(own) = b.get_mut("accountSettings").and_then(Value::as_object_mut) {
        cut |= own.remove("accountImages").and_then(|v| v.as_object().map(|m| !m.is_empty())).unwrap_or(false);
        for sig in own.get_mut("signatures").and_then(Value::as_object_mut).into_iter().flat_map(|m| m.values_mut()) {
            cut |= bare(sig.get_mut("html"));
        }
        let aliases = own.get_mut("aliases").and_then(Value::as_object_mut).into_iter().flat_map(|m| m.values_mut());
        for alias in aliases.filter_map(Value::as_array_mut).flatten() {
            cut |= bare(alias.pointer_mut("/signature/html"));
        }
    }
    if let Some(export) = b.pointer_mut("/appSettings/socialExport").and_then(Value::as_object_mut) {
        cut |= export.remove("brandImage").is_some_and(|v| !v.is_null());
    }
    cut
}

/// `bundle` as frame texts. Contacts go first when the code gets too long to hold a camera at,
/// then pictures; the settings themselves go whole or not at all ([`FrameError::TooLarge`]).
pub fn encode(password: &str, bundle: &Value) -> Result<SettingsQr, PhoneError> {
    encode_with(password, bundle, crypto::EXPORT_PARAMS)
}

/// [`encode`] with chosen key derivation parameters. For tests only.
#[doc(hidden)]
pub fn encode_with(password: &str, bundle: &Value, params: Params) -> Result<SettingsQr, PhoneError> {
    check_password(password)?;
    let mut b = shaped(bundle);
    let size = |b: &Value| deflated_len(b).unwrap_or((usize::MAX / 2, usize::MAX));
    let short = |b: &Value| {
        let (deflated, plain) = size(b);
        deflated <= SETTINGS_BUDGET_BYTES && plain as u64 <= MAX_PLAIN_BYTES
    };
    let mut left_out = Vec::new();
    let mut without = b.clone();
    if drop_contacts(&mut without) && (!short(&b) || size(&b).0.saturating_sub(size(&without).0) > CONTACTS_BUDGET_BYTES) {
        b = without;
        left_out.push(LeftOut::Contacts);
    }
    if !short(&b) && drop_pictures(&mut b) {
        left_out.push(LeftOut::Pictures);
    }
    let (deflated, plain) = size(&b);
    if plain as u64 > MAX_PLAIN_BYTES || (deflated + SEALED_OVERHEAD).div_ceil(CHUNK_BYTES) > MAX_FRAMES {
        return Err(FrameError::TooLarge.into());
    }
    let sealed = seal_json(password, &b, params)?;
    let frames = frames(&sealed, MAX_FRAME_CHARS)?.iter().map(|f| f.replacen(FRAME_MAGIC, SETTINGS_MAGIC, 1)).collect();
    Ok(SettingsQr { frames, left_out })
}

/// [`encode`] with each frame drawn: `{frames: [svg], count, leftOut: [kind]}`, what the page shows.
pub fn render(password: &str, bundle: &Value) -> Result<Value, String> {
    let qr = encode(password, bundle).map_err(|e| e.to_string())?;
    let svgs = qr.frames.iter().map(|f| super::qr_svg(f)).collect::<Result<Vec<_>, _>>()?;
    Ok(json!({ "count": svgs.len(), "frames": svgs, "leftOut": qr.left_out }))
}

/// The bundle of a settings code (any frame order, repeats allowed). Runs argon2, so call it off
/// the UI/RPC thread. Anything outside the shape [`encode`] sends is left out.
pub fn decode<S: AsRef<str>>(password: &str, frames: &[S]) -> Result<Value, PhoneError> {
    let mut assembler = Assembler::new();
    for frame in frames {
        let rest = frame.as_ref().strip_prefix(SETTINGS_MAGIC).ok_or(FrameError::Format)?;
        assembler.push(&format!("{FRAME_MAGIC}{rest}"))?;
    }
    let bundle: Value = open_json(password, &assembler.finish()?)?;
    if bundle["formatVersion"] != json!(1) {
        return Err(PhoneError::Invalid("unsupported version".into()));
    }
    Ok(shaped(&bundle))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transfer::crypto::MIN_M_KIB;

    const PASSWORD: &str = "correct horse battery";

    fn cheap() -> Params {
        Params { m_kib: MIN_M_KIB, t: 1, p: 1 }
    }

    /// Text that does not deflate away.
    fn noise(chars: usize) -> String {
        let mut x: u32 = 7;
        (0..chars)
            .map(|_| {
                x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                char::from(b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[(x >> 26) as usize])
            })
            .collect()
    }

    fn bundle() -> Value {
        json!({
            "accounts": [{ "id": "a", "email": "a@example.test", "password": "hunter2hunter2", "oauth2RefreshToken": "tok", "imapHost": "imap.example.test" }],
            "accountSettings": { "signatures": { "a": { "html": "<b>Al</b>", "text": "Al", "enabled": true } } },
            "accountOrder": ["a"],
            "appSettings": { "emailTemplates": [{ "id": "t", "name": "Hi", "body": "Hello" }] },
            "theme": "dark",
            "appConfig": { "tags": [], "contacts": "BEGIN:VCARD\nFN:Al\nEND:VCARD\n" },
            "aiEndpointKey": "sk-1",
            "surprise": true,
        })
    }

    #[test]
    fn the_settings_come_out_whole_and_no_sign_in_travels() {
        let qr = encode_with(PASSWORD, &bundle(), cheap()).unwrap();
        assert!(qr.left_out.is_empty());
        assert!(qr.frames.iter().all(|f| f.starts_with("MVQS1:") && f.len() <= MAX_FRAME_CHARS));
        let mut shuffled: Vec<String> = qr.frames.iter().rev().cloned().collect();
        shuffled.push(qr.frames[0].clone());
        let got = decode(PASSWORD, &shuffled).unwrap();
        assert_eq!(got["accounts"], json!([{ "id": "a", "email": "a@example.test" }]));
        for part in PARTS {
            assert_eq!(got[part], bundle()[part], "{part}");
        }
        assert!(got.get("surprise").is_none());
        assert!(!got.to_string().contains("hunter2") && !got.to_string().contains("tok"));
    }

    #[test]
    fn a_wrong_password_and_the_other_kind_of_code_are_refused() {
        let qr = encode_with(PASSWORD, &bundle(), cheap()).unwrap();
        assert!(matches!(decode("another password", &qr.frames), Err(PhoneError::BadPassword)));
        assert!(matches!(encode_with("short", &bundle(), cheap()), Err(PhoneError::Password)));
        let setup: Vec<String> = qr.frames.iter().map(|f| f.replacen(SETTINGS_MAGIC, FRAME_MAGIC, 1)).collect();
        assert!(matches!(decode(PASSWORD, &setup), Err(PhoneError::Frame(FrameError::Format))));
        // Nor does the set-up import take a settings code.
        assert!(super::super::decode_phone_bundle(PASSWORD, &qr.frames).is_err());
    }

    #[test]
    fn contacts_go_first_then_pictures_and_the_settings_never_in_part() {
        let mut b = bundle();
        b["appConfig"]["contacts"] = json!(noise(20_000));
        let qr = encode_with(PASSWORD, &b, cheap()).unwrap();
        assert_eq!(qr.left_out, vec![LeftOut::Contacts]);

        let picture = format!("<b>Al</b><img src=\"data:image/png;base64,{}\">", noise(45_000));
        b["accountSettings"]["signatures"]["a"]["html"] = json!(picture);
        let qr = encode_with(PASSWORD, &b, cheap()).unwrap();
        assert_eq!(qr.left_out, vec![LeftOut::Contacts, LeftOut::Pictures]);
        assert_eq!(decode(PASSWORD, &qr.frames).unwrap()["accountSettings"]["signatures"]["a"]["html"], "<b>Al</b>");

        b["appSettings"]["emailTemplates"][0]["body"] = json!(noise(200_000));
        assert!(matches!(encode_with(PASSWORD, &b, cheap()), Err(PhoneError::Frame(FrameError::TooLarge))));
    }
}
