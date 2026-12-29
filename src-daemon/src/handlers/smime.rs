//! `smime.*` RPCs: the user's own certificates (with their private keys, in the
//! keychain) and other people's (`mailvault_core::smime::contacts`). Reading and
//! checking S/MIME mail is `handlers/pgp.rs::render`; outgoing mail is
//! protected where it is built (`OutgoingEmail::smime`), with what [`equip`] gives it.

use crate::credentials;
use crate::handlers::common::{blocking, str_arg, vec_arg};
use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use mailvault_core::clock::now_secs;
use mailvault_core::smime::{self, contacts, issuers, prefs, withdrawn, StoredIdentity};
use serde_json::{json, Value};
use std::sync::Arc;

fn is(identity: &StoredIdentity, fingerprint: &str) -> bool {
    identity.info().is_ok_and(|i| i.fingerprint == fingerprint)
}

fn file_arg(id: &Value, params: &Value) -> Result<Vec<u8>, RpcResponse> {
    let text = str_arg(id, params, "file")?;
    B64.decode(text).map_err(|e| RpcResponse::error(id.clone(), ipc::INVALID_PARAMS, format!("Invalid file: {e}")))
}

async fn listing(state: &Arc<DaemonState>, ids: Vec<StoredIdentity>) -> Result<Value, String> {
    let dir = state.app_dir.clone();
    blocking(move || contacts::listing(&ids, &dir)).await?
}

/// What outgoing mail is protected with.
pub(crate) async fn keys(state: &Arc<DaemonState>) -> Result<contacts::Keys, String> {
    let ids = credentials::resolve_smime_identities_guarded().await?;
    contacts::Keys::load(ids, &state.app_dir)
}

/// Hands `email` the certificates its S/MIME choice needs. Without them the build is refused
/// (`OutgoingEmail::smime_keys`), so every route that builds a message calls this first.
pub(crate) async fn equip(state: &Arc<DaemonState>, email: &mut mailvault_core::smtp::OutgoingEmail) -> Result<(), String> {
    if email.smime.any() {
        email.smime_keys = Some(keys(state).await?);
    }
    Ok(())
}

async fn answer(state: &Arc<DaemonState>, method: &str, params: &Value, id: &Value) -> Result<Value, RpcResponse> {
    let failed = |e: String| RpcResponse::error(id.clone(), ipc::INTERNAL_ERROR, e);
    let refused = |e: String| RpcResponse::error(id.clone(), ipc::INVALID_PARAMS, e);
    if method == "smime.withdrawn" {
        let chain: Vec<String> = vec_arg(id, params, "chain")?;
        let dir = state.app_dir.clone();
        let runtime = tokio::runtime::Handle::current();
        let answer = blocking(move || withdrawn::check(&dir, &chain, now_secs(), |url| runtime.block_on(withdrawn::download(url)))).await.map_err(failed)?;
        return Ok(json!(answer));
    }
    let ids = match method {
        "smime.import_identity" => {
            let file = file_arg(id, params)?;
            let password = params.get("password").and_then(Value::as_str).unwrap_or_default().to_string();
            // Off the RPC loop: deriving the file's key is slow on purpose.
            let new = blocking(move || smime::import_p12(&file, &password)).await.and_then(|r| r).map_err(refused)?;
            credentials::update_smime_identities(move |ids| {
                for identity in new {
                    ids.retain(|i| i.certs.first() != identity.certs.first());
                    ids.push(identity);
                }
                Ok(())
            })
            .await
        }
        "smime.remove_identity" => {
            let fingerprint = str_arg(id, params, "fingerprint")?;
            credentials::update_smime_identities(move |ids| {
                ids.retain(|i| !is(i, &fingerprint));
                Ok(())
            })
            .await
        }
        "smime.import_contact" => {
            let cert = smime::import_cert(&file_arg(id, params)?).map_err(refused)?;
            let dir = state.app_dir.clone();
            blocking(move || contacts::add(&dir, cert)).await.and_then(|r| r).map_err(failed)?;
            credentials::resolve_smime_identities_guarded().await
        }
        "smime.remove_contact" => {
            let fingerprint = str_arg(id, params, "fingerprint")?;
            let dir = state.app_dir.clone();
            blocking(move || contacts::remove(&dir, &fingerprint)).await.and_then(|r| r).map_err(failed)?;
            credentials::resolve_smime_identities_guarded().await
        }
        "smime.trust_issuer" => {
            let (issuer, signer, domain) = (str_arg(id, params, "issuer")?, str_arg(id, params, "signer")?, str_arg(id, params, "domain")?);
            let dir = state.app_dir.clone();
            blocking(move || issuers::trust(&dir, issuer, &signer, &domain)).await.and_then(|r| r).map_err(refused)?;
            credentials::resolve_smime_identities_guarded().await
        }
        "smime.distrust_issuer" => {
            let (fingerprint, domain) = (str_arg(id, params, "fingerprint")?, str_arg(id, params, "domain")?);
            let dir = state.app_dir.clone();
            blocking(move || issuers::distrust(&dir, &fingerprint, &domain)).await.and_then(|r| r).map_err(failed)?;
            credentials::resolve_smime_identities_guarded().await
        }
        "smime.set_prefs" => {
            let prefs: prefs::Prefs = serde_json::from_value(params.clone()).map_err(|e| refused(e.to_string()))?;
            let dir = state.app_dir.clone();
            blocking(move || prefs::save(&dir, prefs)).await.and_then(|r| r).map_err(failed)?;
            credentials::resolve_smime_identities_guarded().await
        }
        _ => credentials::resolve_smime_identities_guarded().await,
    }
    .map_err(failed)?;
    if method == "smime.check" {
        let from = str_arg(id, params, "from")?;
        let to: Vec<String> = vec_arg(id, params, "to")?;
        let kept = contacts::load(&state.app_dir).map_err(failed)?;
        return Ok(json!(contacts::offer(&ids, &kept, &from, &to, now_secs())));
    }
    listing(state, ids).await.map_err(failed)
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    if !matches!(
        method,
        "smime.list"
            | "smime.check"
            | "smime.import_identity"
            | "smime.remove_identity"
            | "smime.import_contact"
            | "smime.remove_contact"
            | "smime.trust_issuer"
            | "smime.distrust_issuer"
            | "smime.set_prefs"
            | "smime.withdrawn"
    ) {
        return None;
    }
    Some(match answer(state, method, params, &id).await {
        Ok(v) => RpcResponse::success(id, v),
        Err(resp) => resp,
    })
}

#[cfg(test)]
mod tests {
    use crate::state::DaemonState;
    use crate::test_support::handle_request_for_test;
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine as _;
    use mailvault_core::vault_files;
    use serde_json::{json, Value};
    use std::sync::Arc;

    fn fixture(name: &str) -> Vec<u8> {
        std::fs::read(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src-core/tests/fixtures/smime").join(name)).unwrap()
    }

    fn st() -> (tempfile::TempDir, Arc<DaemonState>) {
        let tmp = tempfile::tempdir().unwrap();
        let s = DaemonState::for_test(tmp.path().to_path_buf(), tempfile::tempdir().unwrap().keep(), true);
        std::fs::write(s.app_dir.join("accounts.json"), r#"[{"id":"acc"}]"#).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        (tmp, s)
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> Result<Value, String> {
        let r = handle_request_for_test(s, method, params).await;
        r.result.ok_or_else(|| r.error.map(|e| e.message).unwrap_or_default())
    }

    struct Keys(#[allow(dead_code)] tempfile::TempDir, #[allow(dead_code)] crate::credentials::TestEnvRestore);
    fn keys() -> Keys {
        let restore = crate::credentials::TestEnvRestore::capture();
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("MAILVAULT_TEST_SMIME_KEYS", dir.path().join("ids.json"));
        Keys(dir, restore)
    }

    #[tokio::test]
    async fn certificates_import_list_and_remove_through_the_daemon() {
        let _guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _keys = keys();
        let (_t, s) = st();
        let p12 = B64.encode(fixture("bob.p12"));

        let err = call(&s, "smime.import_identity", json!({"file": p12, "password": "nope"})).await.unwrap_err();
        assert!(err.starts_with("E_SMIME_PASSWORD"), "{err}");
        for _ in 0..2 {
            let listed = call(&s, "smime.import_identity", json!({"file": p12, "password": "secret"})).await.unwrap();
            assert_eq!(listed["identities"].as_array().unwrap().len(), 1, "a second import replaces the first");
            assert_eq!(listed["identities"][0]["emails"], json!(["bob@x.test", "robert@x.test"]));
            assert!(listed["identities"][0].get("key").is_none());
        }
        let listed = call(&s, "smime.import_contact", json!({"file": B64.encode(fixture("ann.cer"))})).await.unwrap();
        assert_eq!(listed["contacts"][0]["emails"], json!(["ann@x.test"]));

        let offer = call(&s, "smime.check", json!({"from": "Bob <bob@x.test>", "to": ["ann@x.test", "eve@x.test"]})).await.unwrap();
        assert_eq!(offer, json!({"canSign": true, "canEncrypt": true, "missing": ["eve@x.test"]}));

        let ann = listed["contacts"][0]["fingerprint"].clone();
        let bob = listed["identities"][0]["fingerprint"].clone();
        call(&s, "smime.remove_contact", json!({"fingerprint": ann})).await.unwrap();
        let empty = call(&s, "smime.remove_identity", json!({"fingerprint": bob})).await.unwrap();
        assert_eq!(empty, json!({"identities": [], "contacts": [], "issuers": [], "prefs": {"hideSubject": false, "checkWithdrawn": false}}));

        assert_eq!(call(&s, "smime.withdrawn", json!({"chain": []})).await.unwrap(), json!({"state": "off"}));
        let listed = call(&s, "smime.set_prefs", json!({"hideSubject": true, "checkWithdrawn": true})).await.unwrap();
        assert_eq!(listed["prefs"], json!({"hideSubject": true, "checkWithdrawn": true}));
        assert_eq!(call(&s, "smime.withdrawn", json!({"chain": []})).await.unwrap(), json!({"state": "unknown"}));
    }

    #[tokio::test]
    async fn a_hidden_subject_is_shown_once_the_mail_is_open() {
        let _guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _keys = keys();
        let (t, s) = st();
        call(&s, "smime.import_identity", json!({"file": B64.encode(fixture("bob.p12")), "password": "secret"})).await.unwrap();
        call(&s, "smime.set_prefs", json!({"hideSubject": true})).await.unwrap();
        let keys = super::keys(&s).await.unwrap();
        let on = mailvault_core::smime::contacts::Protect { sign: false, encrypt: true };
        let plain = b"From: bob@x.test\r\nTo: bob@x.test\r\nSubject: Salary\r\nMessage-ID: <h@x.test>\r\nContent-Type: text/plain\r\n\r\n4242\r\n";
        let raw = mailvault_core::smime::contacts::protect(plain, on, &keys, "bob@x.test", &["bob@x.test".into()], &[], super::now_secs()).unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains("Salary"));
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(vault_files::build_maildir_filename(7, &[])), raw).unwrap();
        let _ = crate::custody::open_into(&s);
        let listed = |s: &Arc<DaemonState>| crate::custody::with_conn(s, |c| mailvault_core::custody::cache::load_by_uids(c, "acc", "INBOX", &[7])).unwrap()[0]["subject"].clone();
        crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::save_headers(c, "acc", "INBOX", &json!({"emails": [{"uid": 7, "subject": "[...]"}]}).to_string())).unwrap();

        let open = call(&s, "maildir_read_light", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7})).await.unwrap();
        assert_eq!(open["subject"], json!("Salary"), "{open}");
        assert_eq!(listed(&s), json!("Salary"), "the list knows it from now on");
    }

    #[tokio::test]
    async fn an_encrypted_message_opens_once_the_certificate_is_imported() {
        let _guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _keys = keys();
        let (t, s) = st();
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join(vault_files::build_maildir_filename(7, &[])), fixture("enc-cbc.eml")).unwrap();
        let p = json!({"accountId": "acc", "mailbox": "INBOX", "uid": 7});

        let locked = call(&s, "maildir_read_light", p.clone()).await.unwrap();
        assert_eq!(locked["smime"], json!({"encrypted": "locked", "signature": null}));
        assert!(locked.get("pgp").is_none());
        assert!(!mailvault_core::pgp::copy_path(&cur, 7).exists());

        call(&s, "smime.import_identity", json!({"file": B64.encode(fixture("bob.p12")), "password": "secret"})).await.unwrap();
        let open = call(&s, "maildir_read_light", p).await.unwrap();
        assert_eq!(open["smime"]["encrypted"], json!("decrypted"));
        assert!(open["html"].as_str().unwrap_or_default().contains("4242"), "{open}");
        assert!(mailvault_core::pgp::copy_path(&cur, 7).exists(), "the first decryption is kept in the vault");
    }

    #[tokio::test]
    async fn an_encrypted_send_never_reaches_the_vault_readable_or_without_a_certificate() {
        let _guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _keys = keys();
        let (t, s) = st();
        let _ = crate::custody::open_into(&s);
        call(&s, "smime.import_identity", json!({"file": B64.encode(fixture("bob.p12")), "password": "secret"})).await.unwrap();
        let stage = json!({
            "accountId": "acc", "mailbox": "Sent", "account": {"email": "bob@x.test", "password": "pw", "imapHost": "127.0.0.1", "imapPort": 1},
            "email": {"to": "ann@x.test", "subject": "Plan", "text": "code 4242", "html": "<p>code 4242</p>", "smime": {"sign": true, "encrypt": true}},
        });
        let sent = || vault_files::list_on_disk(t.path(), "acc", "Sent", None).unwrap();

        let err = call(&s, "compose.stage", stage.clone()).await.unwrap_err();
        assert!(err.contains("E_SMIME_NO_CERT: ann@x.test"), "{err}");
        assert!(sent().is_empty(), "a refused message leaves nothing behind");

        call(&s, "smime.import_contact", json!({"file": B64.encode(fixture("ann.cer"))})).await.unwrap();
        let staged = call(&s, "compose.stage", stage).await.unwrap();
        let cur = vault_files::cur_path(t.path(), "acc", "Sent");
        let file = std::fs::read_dir(&cur).unwrap().filter_map(|e| e.ok()).find(|e| e.path().is_file()).unwrap();
        let raw = String::from_utf8_lossy(&std::fs::read(file.path()).unwrap()).into_owned();
        assert!(raw.contains("application/pkcs7-mime") && !raw.contains("code 4242"), "{raw}");
        let own = call(&s, "maildir_read_light", json!({"accountId": "acc", "mailbox": "Sent", "uid": staged["uid"]})).await.unwrap();
        assert!(own["html"].as_str().unwrap_or_default().contains("4242"), "the sender can read it: {own}");
        assert_eq!(own["smime"]["encrypted"], json!("decrypted"));
    }

    #[tokio::test]
    async fn a_signed_message_says_who_signed_it() {
        let (t, s) = st();
        let cur = vault_files::cur_path(t.path(), "acc", "INBOX");
        std::fs::create_dir_all(&cur).unwrap();
        let mails = [(1, "signed.eml"), (2, "signed-opaque.eml")];
        for (uid, name) in mails {
            std::fs::write(cur.join(vault_files::build_maildir_filename(uid, &[])), fixture(name)).unwrap();
        }
        for (uid, name) in mails {
            let read = call(&s, "maildir_read_light", json!({"accountId": "acc", "mailbox": "INBOX", "uid": uid})).await.unwrap();
            // The fixtures' issuer is a test one, so the signature holds but nobody known vouches for it.
            assert_eq!(read["smime"]["signature"]["state"], json!("unverified"), "{name}: {read}");
            assert_eq!(read["smime"]["signature"]["reason"], json!("issuer"));
            assert_eq!(read["smime"]["encrypted"], Value::Null);
            assert!(read["html"].as_str().unwrap_or_default().contains("4242"), "{name}: {read}");
            assert_eq!(read["hasAttachments"], json!(false), "{name}: the signature is no attachment");
        }
        assert!(mailvault_core::smime::contacts::load(&s.app_dir).unwrap().is_empty(), "only a vouched-for certificate is kept");

        // The user trusts the company's issuer: its mail is valid, until they take that back.
        let _guard = crate::credentials::test_env_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _keys = keys();
        let read = || call(&s, "maildir_read_light", json!({"accountId": "acc", "mailbox": "INBOX", "uid": 1}));
        let offer = read().await.unwrap()["smime"]["signature"]["trust"].clone();
        assert_eq!((&offer["name"], &offer["domain"]), (&json!("TEST ONLY Mail Issuer"), &json!("x.test")));
        let listed = call(&s, "smime.trust_issuer", json!({"issuer": offer["issuer"], "signer": offer["signer"], "domain": offer["domain"]})).await.unwrap();
        assert_eq!(listed["issuers"][0]["fingerprint"], offer["fingerprint"]);
        assert_eq!(mailvault_core::smime::contacts::load(&s.app_dir).unwrap().len(), 1, "mail can be encrypted to the signer now");
        assert_eq!(read().await.unwrap()["smime"]["signature"]["state"], json!("valid"));
        let listed = call(&s, "smime.distrust_issuer", json!({"fingerprint": offer["fingerprint"], "domain": "x.test"})).await.unwrap();
        assert_eq!(listed["issuers"], json!([]));
        assert_eq!(read().await.unwrap()["smime"]["signature"]["state"], json!("unverified"));
    }
}
