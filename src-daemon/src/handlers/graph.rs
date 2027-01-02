//! Daemon RPC routes for Microsoft Graph (Task 5.6), plan
//! `docs/superpowers/plans/2026-09-17-daemon-shell-phase5-network.md`.
//!
//! Naming deviation from the plan text (same convention as Tasks
//! 5.4a/5.4b/5.5, ledgered in `docs/superpowers/ledgers/
//! 2026-09-17-daemon-shell-phase5/progress.md`): flat `graph_*` names, not
//! `graph.*` — their Tauri twins are deleted in this same task, so these
//! belong in `transport.js`'s `DAEMON_OWNED` with no rename layer and no
//! Tauri fallback.
//!
//! Ported verbatim from `src-tauri/src/commands.rs` against
//! `mailvault_core::graph::GraphClient` (already daemon-reachable —
//! `backup.rs` and `src-daemon/src/migration.rs` already construct it
//! in-process), same request/response JSON, one fresh stateless
//! `GraphClient::new(&access_token)` per call, matching the existing
//! stateless-per-call pattern (no new pooling, per the plan).
//!
//! `graph_get_mime` is NOT ported — 0 callers anywhere in `src/` (only its
//! own Tauri definition and `generate_handler!` entry referenced it), so it
//! is deleted outright along with its Tauri twin, not routed here.
//!
//! `graph_cache_mime` bypasses the daemon's `with_vault_write` gate, a
//! pre-existing, already-documented exception (architecture.md:
//! "commands.rs (`graph_cache_mime`)"). It was migrated AS-IS, still ungated
//! (uses `common::vault_root`, not `common::with_vault_write`), per the Task
//! 5.6 scoping call ("fixing it is out of scope, would be scope creep on a
//! security-sensitive migration phase"). Its write itself now goes through
//! `vault_files::store(.., overwrite: false)` under the vault registry's
//! mailbox lock, so the registry holds the row it wrote (vault registry
//! plan, Task 2b); the gate stays off.
use crate::handlers::common::{self, blocking, opt_str_arg, str_arg, u32_arg, vec_arg};
use crate::ipc::{self, RpcResponse};
use crate::state::DaemonState;
use mailvault_core::graph::GraphClient;
use mailvault_core::vault_eml;
use mailvault_core::vault_files;
use serde_json::{json, Value};
use std::sync::Arc;
use tracing::info;

macro_rules! req {
    ($result:expr) => {
        match $result {
            Ok(v) => v,
            Err(resp) => return Some(resp),
        }
    };
}

/// A required bool param — `graph_set_read`/`graph_set_flagged`'s
/// isRead/flagged have no sensible default, unlike the optional booleans
/// elsewhere in this crate (`background`, `permanent`, ...), so this mirrors
/// `common::str_arg`/`u32_arg` rather than an `unwrap_or`.
fn bool_arg(id: &Value, params: &Value, key: &str) -> Result<bool, RpcResponse> {
    params
        .get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| RpcResponse::error(id.clone(), ipc::INVALID_PARAMS, format!("Missing {key}")))
}

/// The light email a reader shows for a message's own bytes, opened when it is
/// encrypted or signed (Graph itself answers such a message with no body).
async fn rendered_email(state: &Arc<DaemonState>, stamp: crate::account_lifecycle::AccountStamp, mailbox: String, uid: u32, raw: Vec<u8>, in_vault: bool) -> Result<Value, String> {
    let state = Arc::clone(state);
    blocking(move || {
        let (bytes, badge) = crate::handlers::pgp::render(&state, stamp, &mailbox, uid, raw, in_vault);
        let mut email = json!(vault_eml::parse_eml_bytes_light(&bytes, uid, vec![])?);
        crate::handlers::pgp::badge(&mut email, badge);
        Ok(email)
    })
    .await?
}

pub(crate) async fn route(state: &Arc<DaemonState>, method: &str, params: &Value, id: Value) -> Option<RpcResponse> {
    Some(match method {
        "graph_list_folders" => {
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let client = GraphClient::new(&access_token);
            match client.list_folders().await {
                Ok(folders) => match serde_json::to_value(&folders) {
                    Ok(v) => RpcResponse::success(id, v),
                    Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e.to_string()),
                },
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "graph_list_messages" => {
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let folder_id = req!(str_arg(&id, params, "folderId"));
            let top = req!(u32_arg(&id, params, "top"));
            let skip = req!(u32_arg(&id, params, "skip"));
            // Only the token injector supplies this fingerprint, from the same record as its token.
            let native_identity = params["_nativeOriginHash"].as_str().and_then(|origin| {
                Some(mailvault_core::imap::NativeHeaderIdentity {
                    account_id: params["accountId"].as_str()?.into(), mailbox: params["mailbox"].as_str()?.into(),
                    uid_validity: None, origin_hash: origin.into(), jmap_mailbox_id: None,
                })
            });
            let expected = if let Some(identity) = &native_identity {
                crate::handlers::cache::native_header_seed(state, &identity.account_id, &identity.mailbox).await
            } else { None };
            let client = GraphClient::new(&access_token);
            // A page read from a moment backwards (the app's cursor), else from the top.
            let listing = match opt_str_arg(params, "before") {
                Some(before) => client.list_messages_before(&folder_id, top, skip, &before).await,
                None => client.list_messages(&folder_id, top, skip).await,
            };
            match listing {
                Ok((messages, next_link)) => {
                    // The uid here is provisional — the message's position in a
                    // `receivedDateTime desc` listing, which moves every time mail
                    // arrives or leaves. It is not an identifier and nothing may
                    // persist by it. cacheManager.listGraphMessages replaces it
                    // with an allocated uid before any caller sees these rows, and
                    // is the only supported way to read this command; the pairing
                    // with `graphMessageIds` below is what makes that possible, so
                    // the two arrays must stay the same length and order.
                    // Verbatim from commands.rs.
                    let headers: Vec<_> = messages
                        .iter()
                        .enumerate()
                        .map(|(i, m)| m.to_email_header((skip + i as u32 + 1) as u32))
                        .collect();
                    let graph_ids: Vec<String> = messages.iter().map(|m| m.id.clone()).collect();
                    RpcResponse::success(
                        id,
                        crate::handlers::cache::with_native_expectation(json!({
                            "headers": headers, "nativeIdentity": native_identity,
                            "nextLink": next_link,
                            "graphMessageIds": graph_ids,
                        }), expected),
                    )
                }
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "graph_get_message" => {
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let message_id = req!(str_arg(&id, params, "messageId"));
            let client = GraphClient::for_purpose(&access_token, "open message");
            match client.get_message(&message_id).await {
                Ok(msg) => match serde_json::to_value(&msg) {
                    Ok(v) => RpcResponse::success(id, v),
                    Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e.to_string()),
                },
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "graph_cache_mime" => {
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let message_id = req!(str_arg(&id, params, "messageId"));
            let account_id = req!(str_arg(&id, params, "accountId"));
            let mailbox = req!(str_arg(&id, params, "mailbox"));
            let uid = req!(u32_arg(&id, params, "uid"));
            let stamp = match state.account_lifecycle.capture(&account_id) {
                Ok(stamp) => stamp,
                Err(_) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy")),
            };

            let client = GraphClient::for_purpose(&access_token, "open message");
            let raw_bytes = match client.get_mime_content(&message_id).await {
                Ok(b) => b,
                Err(e) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e)),
            };

            // Raw write, deliberately NOT behind `common::with_vault_write`'s
            // gate — see the module doc comment. `common::vault_root` alone
            // still fails with `E_VAULT_UNAVAILABLE:` when the folder is
            // unreachable (same failure mode `vault::root(app_handle)` gave
            // the app-side version), it just never takes the RwLock that
            // would serialize this against a concurrent vault move.
            // The account's download mode decides whether a copy is kept at
            // all (`FetchPolicy::caches_fetched`): On Demand never; an open
            // or export always otherwise; the backfill pipeline's fetch
            // (`intent: "backfill"`) only inside the Keep Recent / Index Only
            // window. Not kept: the parsed email still goes back, every
            // caller reads only `email`, and `cached: false` says no file.
            let opened = crate::handlers::imap::opened_intent(params);
            let date_ms = {
                let date = mailparse::parse_headers(&raw_bytes)
                    .ok()
                    .and_then(|(headers, _)| mailparse::MailHeaderMap::get_first_value(headers.as_slice(), "Date"));
                crate::handlers::imap::email_date_ms(date.as_deref(), None)
            };
            let policy_dir = state.app_dir.clone();
            let policy_account = account_id.clone();
            let keep = blocking(move || crate::handlers::imap::download_policy(&policy_dir, &policy_account))
                .await
                .ok()
                .flatten()
                .is_some_and(|p| p.caches_fetched(opened, date_ms, crate::handlers::imap::now_ms()));
            if !keep {
                // The reads that follow an open (attachments, inline images,
                // source) come from memory: the daemon has no Graph token to
                // fetch this message again (`raw_message`).
                if opened {
                    let _permit = match state.account_lifecycle.try_commit(std::slice::from_ref(&stamp)) {
                        Ok(permit) => permit,
                        Err(_) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy")),
                    };
                    state.raw_messages.remember(&stamp, &mailbox, uid, raw_bytes.clone());
                }
                if state.account_lifecycle.try_commit(std::slice::from_ref(&stamp)).is_err() {
                    return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy"));
                }
                return Some(match rendered_email(state, stamp, mailbox, uid, raw_bytes, false).await {
                    Ok(email) => RpcResponse::success(id, json!({"success": true, "email": email, "cached": false})),
                    Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
                });
            }

            let raw_for_write = raw_bytes.clone();
            let write_state = Arc::clone(state);
            let result_stamp = stamp.clone();
            let (write_account, write_mailbox) = (account_id.clone(), mailbox.clone());
            // Unlike `imap_get_email_light`'s auto-cache (best-effort, only
            // `warn!`s on failure), this write failing fails the whole
            // command — verbatim from commands.rs's `?` propagation, because
            // here the cache write IS the operation, not a side effect of one.
            // `overwrite: false` skips a uid that already has a file, as the
            // `find_file_by_uid` check it replaces did; a write upserts the
            // row and the registry's hook nudges the index.
            let write = blocking(move || -> Result<bool, String> {
                // Built and its blob stored before the mailbox lock (Plan B
                // 7a D3); the lock covers the commit alone.
                let prepared = common::with_vault_write(&write_state, |root| {
                    vault_files::prepare_store(root, &write_account, &write_mailbox, uid, raw_for_write, &[])
                })?;
                common::with_stamped_mailbox_write(&write_state, &stamp, &write_mailbox, |root| {
                    vault_files::store_prepared(&write_state.vault_registry, root, &write_account, &write_mailbox, &prepared, &[], false)
                })
            })
            .await;

            match write {
                Ok(Ok(wrote)) => {
                    if wrote {
                        info!("Graph: cached UID {} for {}/{} ({} bytes)", uid, account_id, mailbox, raw_bytes.len());
                    }
                }
                Ok(Err(e)) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e)),
                Err(join_err) => {
                    return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, format!("Task join error: {join_err}")));
                }
            }

            let email = match rendered_email(state, result_stamp.clone(), mailbox, uid, raw_bytes, true).await {
                Ok(e) => e,
                Err(e) => return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, e)),
            };

            if state.account_lifecycle.try_commit(std::slice::from_ref(&result_stamp)).is_err() {
                return Some(RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.keychainBusy"));
            }

            // Reached only when `store` succeeded: the uid's file is in the vault.
            RpcResponse::success(id, json!({"success": true, "email": email, "cached": true}))
        }

        "graph_set_read" => {
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let message_id = req!(str_arg(&id, params, "messageId"));
            let is_read = req!(bool_arg(&id, params, "isRead"));
            let client = GraphClient::new(&access_token);
            match client.set_read_status(&message_id, is_read).await {
                Ok(()) => RpcResponse::success(id, Value::Null),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "graph_set_flagged" => {
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let message_id = req!(str_arg(&id, params, "messageId"));
            let flagged = req!(bool_arg(&id, params, "flagged"));
            let client = GraphClient::new(&access_token);
            match client.set_flag_status(&message_id, flagged).await {
                Ok(()) => RpcResponse::success(id, Value::Null),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "graph_delete_message" => {
            use crate::message_delete::{delete_one, Mode, Provider, Refusal};
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let message_id = req!(str_arg(&id, params, "messageId"));
            let mode = match Mode::from_params(params) {
                Ok(mode) => mode,
                Err(e) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, e)),
            };
            // Into the deleted-mail bin first when the caller says where the
            // message lives and this computer holds its bytes
            // (`handlers::deleted`). Best effort: a Graph delete moves it to
            // Deleted Items, which still holds it, so the core never treats
            // it as permanent (`message_delete`), whatever `mode` says.
            let place = (opt_str_arg(params, "accountId"), opt_str_arg(params, "mailbox"), params.get("uid").and_then(Value::as_u64));
            let (account_id, mailbox, uid, bin) = match place {
                (Some(account_id), Some(mailbox), Some(uid)) => (account_id, mailbox, uid as u32, true),
                _ => (String::new(), String::new(), 0, false),
            };
            let provider = Provider::Graph { message_id: &message_id, token: &access_token };
            match delete_one(state, provider, &account_id, &mailbox, uid, mode, bin).await {
                Ok(out) => RpcResponse::success(id, out.bin_id.map(|bin_id| json!({ "binId": bin_id })).unwrap_or(Value::Null)),
                // Unreachable for Graph (its capture is best effort), kept total.
                Err(Refusal::BinCapture(e)) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e.wire()),
                Err(Refusal::Server(e)) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
                // Unreachable: no generation is checked outside the delete queue.
                Err(Refusal::Renumbered) => RpcResponse::error(id, ipc::INTERNAL_ERROR, "errors.bulkIdentityChanged".to_string()),
            }
        }

        "graph_move_emails" => {
            use mailvault_core::graph::MoveOutcome;
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let message_ids = req!(vec_arg::<String>(&id, params, "messageIds"));
            let target_folder_id = req!(str_arg(&id, params, "targetFolderId"));
            // Parallel to `messageIds`, with the two folders' names: what the
            // vault files the saved copies under.
            let uids: Vec<u32> = params.get("uids").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default();
            let uid_of: std::collections::HashMap<String, u32> = message_ids.iter().cloned().zip(uids).collect();
            let stamp = state.account_lifecycle.capture(&opt_str_arg(params, "accountId").unwrap_or_default());
            let client = GraphClient::new(&access_token);
            let (client, target) = (&client, target_folder_id.as_str());
            // Every message is tried, `BATCH_CONCURRENCY` at a time, and
            // answered on its own: a failure stops nothing, so the caller
            // knows exactly which moved. `gone`: the source no longer holds it
            // (an earlier move landed with its reply lost; a moved message
            // has a new id), which is not a failure to retry.
            let results = run_batched(message_ids, |msg_id| async move {
                let outcome =
                    retry_throttled(|| client.move_message_outcome(&msg_id, target), |e: &String| throttle_of(e)).await;
                (msg_id, outcome)
            })
            .await;
            let (mut done, mut gone, mut failed, mut moved) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
            for (msg_id, outcome) in results {
                match outcome {
                    Ok(MoveOutcome::Moved(new_id)) => {
                        moved.extend(uid_of.get(&msg_id).map(|uid| (*uid, new_id)));
                        done.push(msg_id)
                    }
                    Ok(MoveOutcome::Gone) => gone.push(msg_id),
                    Err(error) => failed.push(json!({"messageId": msg_id, "error": error})),
                }
            }
            if let (Some(source), Some(target)) = (opt_str_arg(params, "sourceMailbox"), opt_str_arg(params, "targetMailbox")) {
                crate::copy_follow::follow_outlook(state, stamp, source, target, moved).await;
            }
            RpcResponse::success(
                id,
                json!({"success": true, "moved": done.len(), "done": done, "gone": gone, "failed": failed}),
            )
        }

        // Many `graph_delete_message`s in one call: each item through the
        // same `delete_one` (its own best-effort bin copy when the call names
        // the account and mailbox), `BATCH_CONCURRENCY` at a time, a throttle
        // retried, and every item answered on its own. Only bad params fail
        // the call.
        "graph_delete_messages" => {
            use crate::message_delete::{delete_one, Mode, Provider, Refusal};
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Item {
                uid: u32,
                message_id: String,
            }
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let items: Vec<Item> = match params.get("items").cloned().map(serde_json::from_value) {
                Some(Ok(items)) => items,
                Some(Err(e)) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, format!("Invalid items: {e}"))),
                None => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, "Missing items")),
            };
            let mode = match Mode::from_params(params) {
                Ok(mode) => mode,
                Err(e) => return Some(RpcResponse::error(id, ipc::INVALID_PARAMS, e)),
            };
            let (account_id, mailbox, bin) = match (opt_str_arg(params, "accountId"), opt_str_arg(params, "mailbox")) {
                (Some(account_id), Some(mailbox)) => (account_id, mailbox, true),
                _ => (String::new(), String::new(), false),
            };
            let (token, account_id, mailbox) = (access_token.as_str(), account_id.as_str(), mailbox.as_str());
            let results = run_batched(items, |item| async move {
                let outcome = retry_throttled(
                    || {
                        let provider = Provider::Graph { message_id: &item.message_id, token };
                        delete_one(state, provider, account_id, mailbox, item.uid, mode, bin)
                    },
                    |refusal: &Refusal| match refusal {
                        Refusal::Server(e) => throttle_of(e),
                        _ => None,
                    },
                )
                .await;
                (item.uid, outcome)
            })
            .await;
            let (mut done, mut failed, mut bin_ids) = (Vec::new(), Vec::new(), serde_json::Map::new());
            for (uid, outcome) in results {
                match outcome {
                    Ok(out) => {
                        done.push(uid);
                        if let Some(bin_id) = out.bin_id {
                            bin_ids.insert(uid.to_string(), json!(bin_id));
                        }
                    }
                    Err(refusal) => {
                        let error = match refusal {
                            Refusal::BinCapture(e) => e.wire(),
                            Refusal::Server(e) => e,
                            Refusal::Renumbered => "errors.bulkIdentityChanged".to_string(),
                        };
                        failed.push(json!({"uid": uid, "error": error}));
                    }
                }
            }
            RpcResponse::success(id, json!({"done": done, "failed": failed, "binIds": bin_ids}))
        }

        "graph_create_folder" => {
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let display_name = req!(str_arg(&id, params, "displayName"));
            let parent_folder_id = opt_str_arg(params, "parentFolderId");
            let client = GraphClient::new(&access_token);
            match client.create_folder(&display_name, parent_folder_id.as_deref()).await {
                Ok(folder) => match serde_json::to_value(&folder) {
                    Ok(v) => RpcResponse::success(id, v),
                    Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e.to_string()),
                },
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "graph_rename_folder" => {
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let folder_id = req!(str_arg(&id, params, "folderId"));
            let display_name = req!(str_arg(&id, params, "displayName"));
            let client = GraphClient::new(&access_token);
            match client.rename_folder(&folder_id, &display_name).await {
                Ok(()) => RpcResponse::success(id, Value::Null),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "graph_move_folder" => {
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let folder_id = req!(str_arg(&id, params, "folderId"));
            let destination_id = req!(str_arg(&id, params, "destinationId"));
            let client = GraphClient::new(&access_token);
            match client.move_folder(&folder_id, &destination_id).await {
                Ok(()) => RpcResponse::success(id, Value::Null),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        "graph_delete_folder" => {
            let access_token = req!(str_arg(&id, params, "accessToken"));
            let folder_id = req!(str_arg(&id, params, "folderId"));
            let client = GraphClient::new(&access_token);
            match client.delete_folder(&folder_id).await {
                Ok(()) => RpcResponse::success(id, Value::Null),
                Err(e) => RpcResponse::error(id, ipc::INTERNAL_ERROR, e),
            }
        }

        _ => return None,
    })
}

/// One account's folders, listed once for all the folders a search reads.
pub(crate) type SearchFolders = tokio::sync::OnceCell<Vec<mailvault_core::graph::GraphMailFolder>>;

/// The search screen's server lane for an Outlook account
/// (`mail_search::run_server_lane`): the matching headers of `mailbox`, each
/// with its Graph id, and how many messages the folder holds. A hit gets its
/// uid from the folder's ledger, as a listed message does, so every action on
/// a row works on it.
pub(crate) async fn server_search(
    state: &Arc<DaemonState>,
    config: &mailvault_core::imap::ImapConfig,
    account_id: &str,
    mailbox: &str,
    search: &mailvault_core::imap::ServerSearch<'_>,
    folders: &SearchFolders,
) -> Result<(Vec<(mailvault_core::imap::EmailHeader, String)>, u32, mailvault_core::imap::NativeHeaderIdentity), String> {
    let stamp = state.account_lifecycle.capture(account_id).map_err(|_| "errors.keychainBusy".to_owned())?;
    let token = config.access_token.as_deref().filter(|t| !t.is_empty()).ok_or("OAuth2 access token missing")?;
    let client = GraphClient::new(token).for_account(&config.email);
    let throttled = |e: &String| throttle_of(e);
    let asked = async {
        let folders = folders
            .get_or_try_init(|| async {
                let listed = retry_throttled(|| client.list_folders(), throttled).await?;
                let settings = crate::refresh_worker::settings_now(state).await?;
                if !crate::refresh_worker::graph_folders_adopted(&settings, account_id, &listed) {
                    return Err("errors.syncGraphAdoptionRequired".to_owned());
                }
                Ok(listed)
            })
            .await?;
        let folder = folders.iter().find(|f| f.storage_key == mailbox).ok_or_else(|| format!("No Outlook folder {mailbox}"))?;
        let limit = mailvault_core::imap::SERVER_SEARCH_LIMIT;
        let rows = retry_throttled(|| client.search_folder(&folder.id, search, limit), throttled).await?;
        Ok::<_, String>((rows, u32::try_from(folder.total_item_count).unwrap_or(0)))
    };
    let (rows, exists) = asked.await.inspect_err(|e| {
        if GraphClient::is_token_expired(e) {
            state.tokens.rejected(account_id, token);
        }
    })?;
    let entries = rows.iter().map(|r| (r.message.id.clone(), r.message.internet_message_id.clone())).collect();
    let uids = crate::handlers::cache::graph_allocate(state, stamp, account_id, mailbox, entries).await?;
    let headers = rows
        .into_iter()
        .zip(uids)
        .map(|(row, uid)| {
            let mut header = row.message.to_email_header(uid);
            header.reply_to = row.reply_to.into_iter().next();
            (header, row.message.id)
        })
        .collect();
    let identity = mailvault_core::imap::NativeHeaderIdentity::new(config, account_id, mailbox, None);
    Ok((headers, exists, identity))
}

/// How many Graph calls one batch (`graph_delete_messages`,
/// `graph_move_emails`) keeps in flight.
const BATCH_CONCURRENCY: usize = 4;
/// Tries per message while Graph answers 429, the first included.
const THROTTLE_TRIES: u32 = 3;
/// The longest a throttled message waits before its next try.
const THROTTLE_MAX_WAIT_SECS: u64 = 30;

/// `f` over every item, `BATCH_CONCURRENCY` at a time, answers in input order.
async fn run_batched<I, T, F, Fut>(items: Vec<I>, f: F) -> Vec<T>
where
    F: FnMut(I) -> Fut,
    Fut: std::future::Future<Output = T>,
{
    use futures::StreamExt;
    futures::stream::iter(items).map(f).buffered(BATCH_CONCURRENCY).collect().await
}

/// The seconds Graph asked a throttled call to wait (`(429:retry_after=N)`),
/// `None` for any other error.
pub(crate) fn throttle_of(error: &str) -> Option<u64> {
    GraphClient::is_rate_limited(error).then(|| mailvault_core::sync_core::throttle::retry_after_from(error).unwrap_or(5))
}

/// Wait out a throttle, at most `THROTTLE_MAX_WAIT_SECS`; tests wait the
/// same number of milliseconds.
async fn throttle_pause(secs: u64) {
    let secs = secs.min(THROTTLE_MAX_WAIT_SECS);
    #[cfg(test)]
    let wait = std::time::Duration::from_millis(secs);
    #[cfg(not(test))]
    let wait = std::time::Duration::from_secs(secs);
    tokio::time::sleep(wait).await;
}

/// `attempt` again after a throttle (`throttled` reads the wait out of its
/// error), up to `THROTTLE_TRIES` tries; any other answer is final.
pub(crate) async fn retry_throttled<T, E, F, Fut>(mut attempt: F, throttled: impl Fn(&E) -> Option<u64>) -> Result<T, E>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, E>>,
{
    let mut tries = 1;
    loop {
        match attempt().await {
            Err(e) if tries < THROTTLE_TRIES => match throttled(&e) {
                Some(secs) => {
                    tries += 1;
                    throttle_pause(secs).await;
                }
                None => return Err(e),
            },
            other => return other,
        }
    }
}

/// Test seam for other modules' tests that reach Graph: points the process-wide
/// Graph base at this module's one loopback mock and holds its lock (queue empty,
/// so a stray request gets a 500) until the guard drops. `MAILVAULT_GRAPH_BASE`
/// is read once per process, so nobody else may ever set it to another address.
#[cfg(test)]
pub(crate) fn test_graph_mock() -> std::sync::MutexGuard<'static, ()> {
    tests::mock_graph(Vec::new())
}

/// `test_graph_mock` with the answers the caller's requests should get, in
/// order (`(status, body)`, one per connection; status 0 reads the request
/// and closes the connection without answering), and the request log cleared,
/// so `test_graph_requests` lists only this test's requests.
#[cfg(test)]
pub(crate) fn test_graph_mock_with(responses: Vec<(u16, String)>) -> std::sync::MutexGuard<'static, ()> {
    let guard = tests::mock_graph(responses);
    tests::SEEN.lock().unwrap_or_else(|e| e.into_inner()).clear();
    guard
}

/// The requests the shared Graph mock has answered since the last
/// `test_graph_mock_with`, oldest first. Hold that guard while reading.
#[cfg(test)]
pub(crate) fn test_graph_requests() -> Vec<tests::SeenRequest> {
    tests::SEEN.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[cfg(test)]
struct ResponseGate {
    entered: tokio::sync::oneshot::Sender<()>,
    release: std::sync::mpsc::Receiver<()>,
    done: std::sync::mpsc::Sender<()>,
    skip: usize,
}
#[cfg(test)]
fn response_gate() -> &'static std::sync::Mutex<Option<ResponseGate>> {
    static G: std::sync::OnceLock<std::sync::Mutex<Option<ResponseGate>>> =
        std::sync::OnceLock::new();
    G.get_or_init(Default::default)
}
#[cfg(test)]
pub(crate) struct GraphPause {
    pub entered: tokio::sync::oneshot::Receiver<()>,
    release: Option<std::sync::mpsc::Sender<()>>,
    done: Option<std::sync::mpsc::Receiver<()>>,
    _lock: std::sync::MutexGuard<'static, ()>,
}
#[cfg(test)]
impl GraphPause {
    pub(crate) fn release(&mut self) { self.release.take(); }
}
#[cfg(test)]
impl Drop for GraphPause {
    fn drop(&mut self) {
        let unused = response_gate()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .is_some();
        self.release.take();
        if !unused
            && self
                .done
                .take()
                .unwrap()
                .recv_timeout(std::time::Duration::from_secs(5))
                .is_err()
        {
            std::process::abort();
        }
    }
}
#[cfg(test)]
pub(crate) fn test_graph_paused() -> GraphPause {
    test_graph_paused_with("{}".into())
}
#[cfg(test)]
fn test_graph_paused_with(response: String) -> GraphPause {
    test_graph_paused_responses(vec![(200, response)])
}
#[cfg(test)]
pub(crate) fn test_graph_paused_responses(responses: Vec<(u16, String)>) -> GraphPause {
    test_graph_paused_responses_after(responses, 0)
}
#[cfg(test)]
pub(crate) fn test_graph_paused_responses_after(responses: Vec<(u16, String)>, skip: usize) -> GraphPause {
    let lock = test_graph_mock_with(responses);
    let (entered, notice) = tokio::sync::oneshot::channel();
    let (release, gate) = std::sync::mpsc::channel();
    let (done, finished) = std::sync::mpsc::channel();
    *response_gate().lock().unwrap_or_else(|e| e.into_inner()) = Some(ResponseGate {
        entered,
        release: gate,
        done,
        skip,
    });
    GraphPause {
        entered: notice,
        release: Some(release),
        done: Some(finished),
        _lock: lock,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Mutex, OnceLock};

    // `GraphClient`'s base URL (`mailvault_core::graph::graph_base`) is a
    // process-wide `OnceLock`, read once from `MAILVAULT_GRAPH_BASE` — so
    // every test in this module must share ONE mock server; a second,
    // differently-ported one would be silently ignored after the first test
    // to touch it. `TEST_LOCK` serializes the whole module so no two tests
    // ever race over the shared response queue; `QUEUE` holds exactly the
    // response(s) the next accepted connection(s) should get, popped one per
    // connection in order. The mock never inspects the request itself
    // (method/path/body) — these tests check that `route()` wraps
    // GraphClient's Ok/Err correctly, not Graph's wire protocol (that is
    // `src-core/src/graph.rs`'s own job).
    //
    // ponytail: hand-rolled single-shot HTTP/1.1 responder (no chunked
    // request bodies, no keep-alive) — sufficient for a test fixture. It reads
    // each request through its Content-Length and records it in `SEEN`, which
    // the send tests read back (`test_graph_requests`); this module's own
    // tests never look.
    static TEST_LOCK: Mutex<()> = Mutex::new(());
    static QUEUE: Mutex<VecDeque<(u16, String)>> = Mutex::new(VecDeque::new());
    pub(crate) static SEEN: Mutex<Vec<SeenRequest>> = Mutex::new(Vec::new());
    /// Answers by request path, for calls that run concurrently and so reach
    /// the mock in no fixed order: the first entry whose path the request's
    /// path equals, with an answer left, answers it; else `QUEUE` does.
    static ROUTED: Mutex<Vec<(String, VecDeque<(u16, String)>)>> = Mutex::new(Vec::new());

    /// One request the mock answered: request line, lower-cased headers, body.
    #[derive(Clone, Debug)]
    pub(crate) struct SeenRequest {
        pub method: String,
        pub path: String,
        pub headers: std::collections::HashMap<String, String>,
        pub body: String,
    }

    fn mock_server_port() -> u16 {
        static PORT: OnceLock<u16> = OnceLock::new();
        *PORT.get_or_init(|| {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock graph server");
            let port = listener.local_addr().unwrap().port();
            std::thread::spawn(move || {
                for stream in listener.incoming().flatten() {
                    handle_conn(stream);
                }
            });
            std::env::set_var("MAILVAULT_GRAPH_BASE", format!("http://127.0.0.1:{port}"));
            port
        })
    }

    /// Read one request whole: headers, then the body up to its
    /// Content-Length. Answering after a single read() closed the socket on a
    /// POST body still in flight, which the client can see as a reset.
    fn read_request(stream: &mut TcpStream) -> Option<SeenRequest> {
        let mut raw: Vec<u8> = Vec::new();
        let mut buf = [0u8; 8192];
        let head_end = loop {
            if let Some(p) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break p;
            }
            let n = stream.read(&mut buf).ok().filter(|n| *n > 0)?;
            raw.extend_from_slice(&buf[..n]);
        };
        let head = String::from_utf8_lossy(&raw[..head_end]).into_owned();
        let mut lines = head.split("\r\n");
        let mut request_line = lines.next()?.split(' ');
        let method = request_line.next()?.to_string();
        let path = request_line.next()?.to_string();
        let headers: std::collections::HashMap<String, String> = lines
            .filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())))
            .collect();
        let want: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
        let mut body = raw[head_end + 4..].to_vec();
        while body.len() < want {
            match stream.read(&mut buf) {
                Ok(n) if n > 0 => body.extend_from_slice(&buf[..n]),
                _ => break,
            }
        }
        Some(SeenRequest { method, path, headers, body: String::from_utf8_lossy(&body).into_owned() })
    }

    fn handle_conn(mut stream: TcpStream) {
        // A connection that asked for nothing takes no answer from the queue.
        let Some(req) = read_request(&mut stream) else { return };
        let path = req.path.clone();
        SEEN.lock().unwrap_or_else(|e| e.into_inner()).push(req);
        let routed = ROUTED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter_mut()
            .find(|(p, answers)| *p == path && !answers.is_empty())
            .and_then(|(_, answers)| answers.pop_front());
        let (status, body) = routed.unwrap_or_else(|| {
            QUEUE.lock().unwrap().pop_front().unwrap_or((500, "no response queued".into()))
        });
        let body = body.replace("{{GRAPH_BASE}}",
            &std::env::var("MAILVAULT_GRAPH_BASE").unwrap_or_default());
        let gate = {
            let mut slot = super::response_gate().lock().unwrap_or_else(|e| e.into_inner());
            match slot.as_mut() {
                Some(held) if held.skip > 0 => { held.skip -= 1; None }
                _ => slot.take(),
            }
        };
        let _gate_done = gate.map(|gate| {
            let _ = gate.entered.send(());
            let _ = gate.release.recv_timeout(std::time::Duration::from_secs(5));
            crate::credentials::TestTaskDone(gate.done)
        });
        // Status 0: took the request, and the connection dies unanswered.
        if status == 0 {
            return;
        }
        let reason = if (200..300).contains(&status) {
            "OK"
        } else {
            "Mock Error"
        };
        let resp = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
        let _ = stream.write_all(resp.as_bytes());
    }

    /// Queue the response(s) this test's call is expected to trigger, in
    /// order, and return a guard that serializes this test against every
    /// other test in the module. Callers must hold the guard for the whole
    /// test (`let _g = mock_graph(...)`).
    pub(super) fn mock_graph(responses: Vec<(u16, String)>) -> std::sync::MutexGuard<'static, ()> {
        let guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        mock_server_port();
        let mut q = QUEUE.lock().unwrap();
        q.clear();
        q.extend(responses);
        drop(q);
        ROUTED.lock().unwrap_or_else(|e| e.into_inner()).clear();
        guard
    }

    /// `mock_graph` answering by path (`ROUTED`), request log cleared.
    fn mock_graph_routed(routes: Vec<(&str, Vec<(u16, String)>)>) -> std::sync::MutexGuard<'static, ()> {
        let guard = mock_graph(Vec::new());
        SEEN.lock().unwrap_or_else(|e| e.into_inner()).clear();
        *ROUTED.lock().unwrap_or_else(|e| e.into_inner()) =
            routes.into_iter().map(|(p, answers)| (p.to_string(), answers.into())).collect();
        guard
    }

    fn st() -> Arc<DaemonState> {
        let dir = std::env::temp_dir().join(format!("mv-graph-handler-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = DaemonState::for_test(dir.clone(), dir.clone(), true);
        std::fs::write(dir.join("accounts.json"), r#"[{"id":"acct1"},{"id":"other"}]"#).unwrap();
        state.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&dir)).unwrap());
        state
    }

    async fn call(s: &Arc<DaemonState>, method: &str, params: Value) -> RpcResponse {
        route(s, method, &params, json!(1)).await.expect("routed")
    }

    fn seed_account(s: &Arc<DaemonState>) {
        std::fs::write(s.app_dir.join("accounts.json"), r#"[{"id":"acct1"},{"id":"other"}]"#).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
    }

    async fn retire_acct1(s: &Arc<DaemonState>) {
        let lease = crate::account_workflows::AccountLease::detached_for_test(
            crate::account_workflows::AccountWriteScope { ids: ["acct1".to_owned()].into(), ..Default::default() },
        );
        let mut claim = s.account_lifecycle.try_close(lease, "acct1").unwrap();
        let drained = claim.wait_local_until(tokio::time::Instant::now() + std::time::Duration::from_secs(5)).await.unwrap();
        claim.mark_effects_started(drained).unwrap();
        claim.finish_retired().unwrap();
    }

    fn gone() -> (u16, String) {
        (404, json!({"error": {"code": "ErrorItemNotFound"}}).to_string())
    }

    /// Rokas 2026-12-29: an action never fails. Each request of each action loses its connection
    /// once, and the action still answers.
    #[tokio::test]
    async fn every_action_works_when_a_connection_is_lost() {
        let folder = |id: &str, name: &str| json!({"id": id, "displayName": name, "totalItemCount": 0, "unreadItemCount": 0, "childFolderCount": 0});
        let top = (200, json!({"value": [folder("inb", "Inbox")]}).to_string());
        let batch = (200, json!({"responses": [{"id": "inbox", "status": 200, "body": {"id": "inb"}}]}).to_string());
        let message = json!({"id": "m1", "subject": "s", "isRead": false, "hasAttachments": false}).to_string();
        let none = || (204, String::new());
        let actions: Vec<(&str, Value, Vec<(u16, String)>)> = vec![
            ("graph_list_folders", json!({}), vec![top, batch]),
            ("graph_list_messages", json!({"folderId": "inb", "top": 10, "skip": 0}), vec![(200, json!({"value": []}).to_string())]),
            ("graph_get_message", json!({"messageId": "m1"}), vec![(200, message.clone())]),
            ("graph_cache_mime", json!({"messageId": "m1", "accountId": "acct1", "mailbox": "INBOX", "uid": 1}), vec![(200, "Subject: s\r\n\r\nbody".into())]),
            ("graph_set_read", json!({"messageId": "m1", "isRead": true}), vec![none()]),
            ("graph_set_flagged", json!({"messageId": "m1", "flagged": true}), vec![none()]),
            ("graph_delete_message", json!({"messageId": "m1"}), vec![none()]),
            ("graph_delete_messages", json!({"items": [{"uid": 1, "messageId": "m1"}]}), vec![none()]),
            ("graph_move_emails", json!({"messageIds": ["m1"], "targetFolderId": "f2"}), vec![(201, message)]),
            ("graph_create_folder", json!({"displayName": "New"}), vec![(201, folder("f3", "New").to_string())]),
            ("graph_rename_folder", json!({"folderId": "f2", "displayName": "New"}), vec![none()]),
            ("graph_delete_folder", json!({"folderId": "f2"}), vec![none()]),
        ];
        let mut failed = Vec::new();
        for (method, mut params, answers) in actions {
            params["accessToken"] = json!("tok");
            for lost in 0..answers.len() {
                let mut answers = answers.clone();
                answers.insert(lost, (0, String::new()));
                let _g = test_graph_mock_with(answers);
                let out = call(&st(), method, params.clone()).await;
                let refused = out.result.as_ref().is_some_and(|r| r["failed"].as_array().is_some_and(|f| !f.is_empty()));
                if out.error.is_some() || refused {
                    failed.push(format!("{method}, request {lost}: {:?} {:?}", out.error.map(|e| e.message), out.result));
                }
            }
        }
        assert!(failed.is_empty(), "{}", failed.join("\n"));
    }

    /// The same when the server did the work and only its answer was lost: the repeat finds it done.
    #[tokio::test]
    async fn an_action_that_landed_with_its_answer_lost_is_done() {
        let lost = || (0, String::new());
        let children = |id: &str| (200, json!({"value": [{"id": id, "displayName": "New", "totalItemCount": 0, "unreadItemCount": 0, "childFolderCount": 0}]}).to_string());
        let moved = (201, json!({"id": "f1"}).to_string());
        for (method, mut params, answers, requests) in [
            ("graph_move_emails", json!({"messageIds": ["m1"], "targetFolderId": "f2"}), vec![lost(), gone()], 2),
            ("graph_delete_message", json!({"messageId": "m1"}), vec![lost(), gone()], 2),
            ("graph_delete_folder", json!({"folderId": "f1"}), vec![lost(), gone()], 2),
            ("graph_create_folder", json!({"displayName": "New", "parentFolderId": "p"}), vec![lost(), (409, "{}".into()), children("f1")], 3),
            // A folder move is asked again only when the folder is not there yet.
            ("graph_move_folder", json!({"folderId": "f1", "destinationId": "p"}), vec![lost(), children("f1")], 2),
            ("graph_move_folder", json!({"folderId": "f1", "destinationId": "p"}), vec![lost(), children("other"), moved], 3),
        ] {
            params["accessToken"] = json!("tok");
            let _g = test_graph_mock_with(answers);
            let out = call(&st(), method, params).await;
            assert!(out.error.is_none(), "{method}: {:?}", out.error.map(|e| e.message));
            if method == "graph_move_emails" {
                let r = out.result.unwrap();
                assert_eq!((&r["gone"], &r["failed"]), (&json!(["m1"]), &json!([])));
            }
            assert_eq!(test_graph_requests().len(), requests, "{method}");
        }
    }

    /// An upload that lost its answer is made again only when Drafts holds no copy of it.
    #[tokio::test]
    async fn an_upload_whose_answer_is_lost_is_never_made_twice() {
        let mime = b"Message-ID: <a@x>\r\nSubject: s\r\n\r\nbody";
        let hits = |ids: Value| (200, json!({"value": ids}).to_string());
        let made = (201, json!({"id": "d1"}).to_string());
        let client = || GraphClient::new("tok");
        {
            let _g = test_graph_mock_with(vec![(0, String::new()), hits(json!([])), made.clone()]);
            assert_eq!(client().create_message_from_mime(mime).await.unwrap(), "d1");
        }
        {
            let _g = test_graph_mock_with(vec![(0, String::new()), hits(json!([{"id": "d1"}])), made.clone()]);
            client().create_message_from_mime(mime).await.unwrap_err();
            assert_eq!(test_graph_requests().len(), 2);
        }
        // The move after it landed with its answer lost: the message is in the folder.
        let _g = test_graph_mock_with(vec![made, (0, String::new()), gone(), hits(json!([{"id": "m9"}]))]);
        assert_eq!(crate::migration::migrate_email_to_graph(mime, &client(), "f2", false, false, &mut Default::default()).await.unwrap(), "m9");
    }

    #[tokio::test]
    async fn p2_delayed_mime_cannot_recreate_retired_mailbox() {
        let s = st();
        seed_account(&s);
        let mut pause = test_graph_paused_with("From: a@b.com\r\nSubject: old\r\n\r\nOld body".into());
        let held = Arc::clone(&s);
        let task = tokio::spawn(async move {
            call(&held, "graph_cache_mime", json!({"accessToken":"tok","messageId":"m1","accountId":"acct1","mailbox":"new-folder","uid":7})).await
        });
        (&mut pause.entered).await.expect("real Graph MIME request arrived");
        retire_acct1(&s).await;
        let a_tree = s.data_dir.join("Maildir").join("acct1");
        let _ = std::fs::remove_dir_all(&a_tree);
        drop(pause);
        let result = task.await.unwrap();
        assert!(!a_tree.exists(), "old Graph MIME recreated retired account tree");
        assert!(result.result.is_none(), "revoked Graph MIME must be refused");
    }

    #[tokio::test]
    async fn p2_delayed_on_demand_mime_cannot_remember_retired_body() {
        let s = st();
        seed_account(&s);
        std::fs::write(s.app_dir.join("frontend-settings.json"),
            json!({"mailvault-settings":{"state":{"fetchMode":"onDemand"}}}).to_string()).unwrap();
        let raw = "From: a@b.com\r\nSubject: old\r\nMessage-ID: <old@x>\r\n\r\nOld body";
        crate::custody::with_conn(&s, |c| mailvault_core::custody::cache::save_headers(c, "acct1", "INBOX",
            &json!({"emails":[{"uid":7,"messageId":"<old@x>"}]}).to_string())).unwrap();
        let mut pause = test_graph_paused_with(raw.into());
        let held = Arc::clone(&s);
        let task = tokio::spawn(async move {
            call(&held, "graph_cache_mime", json!({"accessToken":"tok","messageId":"m1","accountId":"acct1","mailbox":"INBOX","uid":7})).await
        });
        (&mut pause.entered).await.expect("real Graph MIME request arrived");
        retire_acct1(&s).await;
        drop(pause);
        let result = task.await.unwrap();
        assert!(!s.raw_messages.test_holds("acct1", "INBOX", 7),
            "old On Demand MIME remembered a retired body");
        assert!(result.result.is_none(), "revoked Graph MIME must be refused");
    }

    /// Every optional field present (even as `null`) — none of `GraphMessage`'s
    /// fields carry `#[serde(default)]`, so a key missing entirely is a
    /// deserialization error, not a `None`.
    fn graph_message_json(id: &str) -> Value {
        json!({
            "id": id, "subject": "Hi", "from": null, "toRecipients": null,
            "ccRecipients": null, "bccRecipients": null, "receivedDateTime": "2026-01-01T00:00:00Z",
            "sentDateTime": null, "isRead": false, "hasAttachments": false,
            "internetMessageId": null, "body": null, "internetMessageHeaders": null,
        })
    }

    fn graph_folder_json(id: &str, name: &str) -> Value {
        json!({"id": id, "displayName": name, "totalItemCount": 5, "unreadItemCount": 1})
    }

    #[tokio::test]
    async fn list_folders_resolves_well_known_names_and_assigns_storage_keys() {
        // Two requests: GET /me/mailFolders, then POST /me/$batch resolving
        // the six well-known folder ids (`resolve_well_known_ids`).
        let list_resp = json!({"value": [graph_folder_json("fld-inbox", "Inbox")], "@odata.nextLink": null});
        let batch_resp = json!({"responses": [{"id": "inbox", "status": 200, "body": {"id": "fld-inbox"}}]});
        let _g = mock_graph(vec![(200, list_resp.to_string()), (200, batch_resp.to_string())]);
        let s = st();

        let resp = call(&s, "graph_list_folders", json!({"accessToken": "tok"})).await;
        let folders = resp.result.expect("success");
        let folders = folders.as_array().unwrap();
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0]["id"], json!("fld-inbox"));
        assert_eq!(folders[0]["storageKey"], json!("INBOX"));
    }

    #[tokio::test]
    async fn list_folders_brings_the_subfolders_and_fails_whole() {
        let mut work = graph_folder_json("fld-work", "Work");
        work["childFolderCount"] = json!(1);
        let top = json!({"value": [graph_folder_json("fld-inbox", "Inbox"), work]}).to_string();
        let batch = json!({"responses": [{"id": "inbox", "status": 200, "body": {"id": "fld-inbox"}}]}).to_string();
        let children = json!({"value": [graph_folder_json("fld-sub", "Clients")]}).to_string();
        {
            let _g = mock_graph(vec![(200, top.clone()), (200, batch.clone()), (200, children)]);
            let folders = call(&st(), "graph_list_folders", json!({"accessToken": "tok"})).await.result.expect("success");
            assert_eq!((&folders[2]["storageKey"], &folders[2]["nested"]), (&json!("Work/Clients"), &json!(true)), "{folders}");
        }
        let _g = mock_graph(vec![(200, top), (200, batch), (403, "{}".to_string())]);
        assert!(call(&st(), "graph_list_folders", json!({"accessToken": "tok"})).await.error.is_some(), "a folder left out would read as gone");
    }

    #[tokio::test]
    async fn list_messages_shapes_headers_and_graph_message_ids() {
        let list_resp = json!({
            "value": [graph_message_json("m1"), graph_message_json("m2")],
            "@odata.nextLink": null,
        });
        let _g = mock_graph(vec![(200, list_resp.to_string())]);
        let s = st();

        let resp = call(
            &s,
            "graph_list_messages",
            json!({"accessToken": "tok", "folderId": "inbox", "top": 50, "skip": 0}),
        )
        .await;
        let result = resp.result.expect("success");
        let headers = result["headers"].as_array().unwrap();
        assert_eq!(headers.len(), 2);
        // uid = skip + i + 1, matching commands.rs's synthetic allocation.
        assert_eq!(headers[0]["uid"], json!(1));
        assert_eq!(headers[1]["uid"], json!(2));
        assert_eq!(result["graphMessageIds"], json!(["m1", "m2"]));
        assert!(result["nextLink"].is_null());
    }

    #[tokio::test]
    async fn get_message_returns_the_graph_message() {
        let _g = mock_graph(vec![(200, graph_message_json("m1").to_string())]);
        let s = st();

        let resp = call(&s, "graph_get_message", json!({"accessToken": "tok", "messageId": "m1"})).await;
        assert_eq!(resp.result.expect("success")["id"], json!("m1"));
    }

    #[tokio::test]
    async fn get_message_propagates_a_graph_error() {
        let _g = mock_graph(vec![(401, json!({"error": "expired token"}).to_string())]);
        let s = st();

        let resp = call(&s, "graph_get_message", json!({"accessToken": "tok", "messageId": "m1"})).await;
        assert!(resp.result.is_none(), "a Graph 401 must not report success");
    }

    #[tokio::test]
    async fn cache_mime_writes_the_vault_file_and_returns_the_light_email() {
        let raw_eml = "From: a@b.com\r\nSubject: hi\r\n\r\nBody text";
        let _g = mock_graph(vec![(200, raw_eml.to_string())]);
        let s = st();

        let resp = call(
            &s,
            "graph_cache_mime",
            json!({"accessToken": "tok", "messageId": "m1", "accountId": "acct1", "mailbox": "INBOX", "uid": 7}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["email"]["subject"], json!("hi"));

        let cur_dir = vault_files::cur_path(&s.data_dir, "acct1", "INBOX");
        assert!(vault_eml::find_file_by_uid(&cur_dir, 7).is_some(), "the raw .eml must land in the vault's cur dir");
        assert_eq!(result["cached"], json!(true));
    }

    /// On Demand keeps no body on disk (Track H): the parsed email still
    /// comes back, but no vault file is written and `cached` says so.
    #[tokio::test]
    async fn cache_mime_writes_nothing_for_an_on_demand_account() {
        let _g = mock_graph(vec![(200, "From: a@b.com\r\nSubject: hi\r\n\r\nBody".to_string())]);
        let s = st();
        let settings = json!({"mailvault-settings": {"state": {"fetchMode": "onDemand", "localCacheDurationMonths": 3}}});
        std::fs::write(s.app_dir.join("frontend-settings.json"), settings.to_string()).unwrap();

        let resp = call(
            &s,
            "graph_cache_mime",
            json!({"accessToken": "tok", "messageId": "m1", "accountId": "acct1", "mailbox": "INBOX", "uid": 7}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["email"]["subject"], json!("hi"));
        assert_eq!(result["cached"], json!(false));
        let cur_dir = vault_files::cur_path(&s.data_dir, "acct1", "INBOX");
        assert!(vault_eml::find_file_by_uid(&cur_dir, 7).is_none(), "On Demand writes no vault file");
    }

    /// Keep Recent: the backfill pipeline's fetch of an old message writes
    /// nothing; the same message opened is cached.
    #[tokio::test]
    async fn cache_mime_backfill_follows_the_window_and_an_open_does_not() {
        let old = "From: a@b.com\r\nSubject: hi\r\nDate: Thu, 01 Jan 2015 00:00:00 +0000\r\n\r\nBody";
        let _g = mock_graph(vec![(200, old.to_string()), (200, old.to_string())]);
        let s = st();
        let settings = json!({"mailvault-settings": {"state": {"fetchMode": "keepRecent", "localCacheDurationMonths": 3}}});
        std::fs::write(s.app_dir.join("frontend-settings.json"), settings.to_string()).unwrap();
        let cur_dir = vault_files::cur_path(&s.data_dir, "acct1", "INBOX");

        let params = json!({"accessToken": "tok", "messageId": "m1", "accountId": "acct1", "mailbox": "INBOX", "uid": 7, "intent": "backfill"});
        let backfill = call(&s, "graph_cache_mime", params).await.result.expect("success");
        assert_eq!(backfill["cached"], json!(false));
        assert!(vault_eml::find_file_by_uid(&cur_dir, 7).is_none());

        let params = json!({"accessToken": "tok", "messageId": "m1", "accountId": "acct1", "mailbox": "INBOX", "uid": 7});
        let opened = call(&s, "graph_cache_mime", params).await.result.expect("success");
        assert_eq!(opened["cached"], json!(true));
        assert!(vault_eml::find_file_by_uid(&cur_dir, 7).is_some());
    }

    /// The write goes through `vault_files::store`, so a verified mailbox
    /// holds the new row with no relisting.
    #[tokio::test]
    async fn cache_mime_records_the_file_in_a_verified_registry() {
        let _g = mock_graph(vec![(200, "From: a@b.com\r\nSubject: hi\r\n\r\nBody".to_string())]);
        let s = st();
        let reg = &s.vault_registry;
        assert_eq!(reg.uid_sets(&s.data_dir, "acct1", "INBOX"), Some((vec![], vec![])));

        let resp = call(
            &s,
            "graph_cache_mime",
            json!({"accessToken": "tok", "messageId": "m1", "accountId": "acct1", "mailbox": "INBOX", "uid": 7}),
        )
        .await;
        assert_eq!(resp.result.expect("success")["cached"], json!(true));
        assert_eq!(reg.uid_sets(&s.data_dir, "acct1", "INBOX"), Some((vec![7], vec![])));
        assert_eq!(reg.listing_count(), 1, "the row came from the write, not a relisting");
    }

    #[tokio::test]
    async fn cache_mime_skips_the_write_when_a_file_for_the_uid_already_exists() {
        let raw_eml = "From: a@b.com\r\nSubject: first\r\n\r\nBody";
        let s = st();
        let cur_dir = vault_files::cur_path(&s.data_dir, "acct1", "INBOX");
        std::fs::create_dir_all(&cur_dir).unwrap();
        std::fs::write(cur_dir.join(format!("7{}.eml", mailvault_core::maildir::INFO_PREFIX)), b"already here").unwrap();

        let _g = mock_graph(vec![(200, raw_eml.to_string())]);
        let resp = call(
            &s,
            "graph_cache_mime",
            json!({"accessToken": "tok", "messageId": "m1", "accountId": "acct1", "mailbox": "INBOX", "uid": 7}),
        )
        .await;
        assert_eq!(resp.result.expect("success")["success"], json!(true));
        // The pre-existing file must be untouched (`maildir_store_raw`
        // semantics: overwrite: false), not replaced with the fetched bytes.
        assert_eq!(std::fs::read(cur_dir.join(format!("7{}.eml", mailvault_core::maildir::INFO_PREFIX))).unwrap(), b"already here");
    }

    #[tokio::test]
    async fn set_read_succeeds_and_returns_null() {
        let _g = mock_graph(vec![(200, String::new())]);
        let s = st();
        let resp = call(&s, "graph_set_read", json!({"accessToken": "tok", "messageId": "m1", "isRead": true})).await;
        assert_eq!(resp.result, Some(Value::Null));
    }

    #[tokio::test]
    async fn set_flagged_succeeds_and_returns_null() {
        let _g = mock_graph(vec![(200, String::new())]);
        let s = st();
        let resp = call(&s, "graph_set_flagged", json!({"accessToken": "tok", "messageId": "m1", "flagged": true})).await;
        assert_eq!(resp.result, Some(Value::Null));
    }

    #[tokio::test]
    async fn delete_message_succeeds_and_returns_null() {
        let _g = mock_graph(vec![(200, String::new())]);
        let s = st();
        let resp = call(&s, "graph_delete_message", json!({"accessToken": "tok", "messageId": "m1"})).await;
        assert_eq!(resp.result, Some(Value::Null));
    }

    /// Told where the message lives, the delete keeps the vault's copy in the
    /// bin first, and downloads nothing: Deleted Items holds the message.
    #[tokio::test]
    async fn a_delete_told_where_the_message_lives_bins_the_local_copy_first() {
        let raw = "From: a@x.com\r\nSubject: Bye\r\nMessage-ID: <g1@x>\r\n\r\nbody\r\n";
        let _g = mock_graph(vec![(200, String::new())]);
        let s = st();
        common::with_mailbox_write(&s, "acct1", "INBOX", |root| vault_files::store(&s.vault_registry, root, "acct1", "INBOX", 7, raw.as_bytes(), &[], false)).unwrap();
        let resp = call(
            &s,
            "graph_delete_message",
            json!({"accessToken": "tok", "messageId": "m1", "accountId": "acct1", "mailbox": "INBOX", "uid": 7}),
        )
        .await;
        let bin_id = resp.result.expect("success")["binId"].as_str().expect("a bin id").to_string();
        let kept = mailvault_core::app_db::with(&s.app_dir, |c| mailvault_core::app_db::deleted::get(c, &bin_id)).unwrap().unwrap();
        assert_eq!((kept.account_id.as_str(), kept.mailbox.as_str(), kept.uid), ("acct1", "INBOX", 7));
        assert_eq!(mailvault_core::app_db::deleted::read_eml(&s.app_dir, &bin_id).unwrap(), raw.as_bytes());
    }

    /// No local copy: nothing is downloaded and nothing kept, since the
    /// daemon could never fetch the Deleted Items copy back.
    #[tokio::test]
    async fn a_delete_with_no_local_copy_downloads_nothing() {
        let _g = mock_graph(vec![(200, String::new())]);
        let s = st();
        let resp = call(
            &s,
            "graph_delete_message",
            json!({"accessToken": "tok", "messageId": "m1", "accountId": "acct1", "mailbox": "INBOX", "uid": 7}),
        )
        .await;
        assert_eq!(resp.result, Some(Value::Null));
        assert!(QUEUE.lock().unwrap().is_empty(), "the one queued answer was the DELETE's");
    }

    #[tokio::test]
    async fn move_emails_moves_each_id_and_counts_them() {
        let _g = mock_graph(vec![
            (200, graph_message_json("m1").to_string()),
            (200, graph_message_json("m2").to_string()),
        ]);
        let s = st();
        let resp = call(
            &s,
            "graph_move_emails",
            json!({"accessToken": "tok", "messageIds": ["m1", "m2"], "targetFolderId": "fld-archive"}),
        )
        .await;
        let result = resp.result.expect("success");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["moved"], json!(2));
    }

    /// Named by the call, the saved copy of each message that moved goes to the
    /// uid the target's ledger gives its new id: the one a listing will show.
    #[tokio::test]
    async fn a_saved_copy_follows_an_outlook_move() {
        use crate::test_support::{save_copy, saved_copies};
        let _g = mock_graph(vec![(200, graph_message_json("m1-new").to_string()), not_found()]);
        let s = st();
        save_copy(&s, "acct1", "INBOX", 7, "a");
        save_copy(&s, "acct1", "INBOX", 8, "b");
        let r = call(
            &s,
            "graph_move_emails",
            json!({
                "accessToken": "tok", "accountId": "acct1", "messageIds": ["m1", "m2"], "targetFolderId": "fld-archive",
                "uids": [7, 8], "sourceMailbox": "INBOX", "targetMailbox": "Archive",
            }),
        )
        .await
        .result
        .expect("success");
        assert_eq!(r["done"], json!(["m1"]));
        assert_eq!(saved_copies(&s, "acct1", "INBOX"), vec![(8, "b".to_string())], "the one that did not move stays");
        let uid = {
            let path = s.data_dir.join("email_cache").join(mailvault_core::header_cache::cache_base_name("acct1", "Archive")).join(mailvault_core::graph_ledger::LEDGER_FILE);
            *mailvault_core::graph_ledger::load(&path).unwrap().iter().find(|(_, id)| *id == "m1-new").expect("a ledger row").0
        };
        assert_eq!(saved_copies(&s, "acct1", "Archive"), vec![(uid, "a".to_string())]);
    }

    // ── Batched delete and move: per-message results ──

    fn not_found() -> (u16, String) {
        (404, json!({"error": {"code": "ErrorItemNotFound", "message": "gone"}}).to_string())
    }

    fn throttled() -> (u16, String) {
        (429, json!({"error": {"code": "TooManyRequests"}}).to_string())
    }

    fn keep_local(s: &Arc<DaemonState>, uid: u32) {
        let raw = format!("From: a@x.com\r\nSubject: Bye {uid}\r\nMessage-ID: <g{uid}@x>\r\n\r\nbody\r\n");
        common::with_mailbox_write(s, "acct1", "INBOX", |root| {
            vault_files::store(&s.vault_registry, root, "acct1", "INBOX", uid, raw.as_bytes(), &[], false)
        })
        .unwrap();
    }

    fn bin_rows(s: &Arc<DaemonState>, uid: u32) -> usize {
        mailvault_core::app_db::with(&s.app_dir, |c| mailvault_core::app_db::deleted::captures_of(c, &s.app_dir, "acct1", "INBOX", uid))
            .unwrap()
            .len()
    }

    fn requests_to(path: &str) -> usize {
        test_graph_requests().iter().filter(|r| r.path == path).count()
    }

    fn delete_items(uids: &[u32]) -> Value {
        json!({
            "accessToken": "tok", "accountId": "acct1", "mailbox": "INBOX", "mode": "auto",
            "items": uids.iter().map(|u| json!({"uid": u, "messageId": format!("m{u}")})).collect::<Vec<_>>(),
        })
    }

    /// One refused delete fails that message alone: the rest are deleted,
    /// each with its own bin copy, and the refused one keeps no bin row.
    #[tokio::test]
    async fn a_batch_delete_carries_on_past_a_failure_and_answers_per_uid() {
        let _g = mock_graph_routed(vec![
            ("/me/messages/m7", vec![(204, String::new())]),
            ("/me/messages/m8", vec![(500, json!({"error": {"code": "InternalServerError"}}).to_string())]),
            ("/me/messages/m9", vec![(204, String::new())]),
        ]);
        let s = st();
        for uid in [7, 8, 9] {
            keep_local(&s, uid);
        }
        let resp = call(&s, "graph_delete_messages", delete_items(&[7, 8, 9])).await;
        let out = resp.result.expect("a batch answers success");
        assert_eq!(out["done"], json!([7, 9]));
        let failed = out["failed"].as_array().unwrap();
        assert_eq!(failed.len(), 1);
        assert_eq!(failed[0]["uid"], json!(8));
        assert!(failed[0]["error"].as_str().unwrap().contains("500"), "{failed:?}");
        let bins = out["binIds"].as_object().unwrap();
        assert_eq!(bins.keys().cloned().collect::<Vec<_>>(), vec!["7".to_string(), "9".to_string()]);
        assert_ne!(bins["7"], bins["9"], "each message has its own bin copy");
        assert_eq!((bin_rows(&s, 7), bin_rows(&s, 8), bin_rows(&s, 9)), (1, 0, 1));
        assert_eq!(test_graph_requests().len(), 3, "one DELETE each, no retry of a plain failure");
    }

    /// A message Graph no longer has counts as deleted (`delete_message`).
    #[tokio::test]
    async fn a_batch_delete_counts_a_message_already_gone_as_done() {
        let _g = mock_graph_routed(vec![("/me/messages/m7", vec![not_found()])]);
        let s = st();
        let out = call(&s, "graph_delete_messages", delete_items(&[7])).await.result.expect("success");
        assert_eq!(out["done"], json!([7]));
        assert_eq!(out["failed"], json!([]));
    }

    /// A throttled delete waits and is sent again; the retry's capture reuses
    /// nothing orphaned: one bin row for the message.
    #[tokio::test]
    async fn a_throttled_delete_is_retried_and_lands() {
        let _g = mock_graph_routed(vec![
            ("/me/messages/m7", vec![throttled(), (204, String::new())]),
            ("/me/messages/m8", vec![(204, String::new())]),
        ]);
        let s = st();
        keep_local(&s, 7);
        let out = call(&s, "graph_delete_messages", delete_items(&[7, 8])).await.result.expect("success");
        assert_eq!(out["done"], json!([7, 8]));
        assert_eq!(out["failed"], json!([]));
        assert_eq!(requests_to("/me/messages/m7"), 2);
        assert!(out["binIds"]["7"].is_string());
        assert_eq!(bin_rows(&s, 7), 1, "the throttled try leaves no orphan bin row");
    }

    /// Three throttles in a row: that message fails, after three tries.
    #[tokio::test]
    async fn a_delete_throttled_three_times_fails_alone() {
        let _g = mock_graph_routed(vec![
            ("/me/messages/m7", vec![throttled(), throttled(), throttled(), (204, String::new())]),
            ("/me/messages/m8", vec![(204, String::new())]),
        ]);
        let s = st();
        let out = call(&s, "graph_delete_messages", delete_items(&[7, 8])).await.result.expect("success");
        assert_eq!(out["done"], json!([8]));
        assert_eq!(out["failed"][0]["uid"], json!(7));
        assert!(out["failed"][0]["error"].as_str().unwrap().contains("429"));
        assert_eq!(requests_to("/me/messages/m7"), 3, "three tries, no fourth");
    }

    /// No place given: nothing is kept in the bin, the deletes still run.
    #[tokio::test]
    async fn a_batch_delete_without_a_mailbox_bins_nothing() {
        let _g = mock_graph_routed(vec![("/me/messages/m7", vec![(204, String::new())])]);
        let s = st();
        keep_local(&s, 7);
        let params = json!({"accessToken": "tok", "items": [{"uid": 7, "messageId": "m7"}]});
        let out = call(&s, "graph_delete_messages", params).await.result.expect("success");
        assert_eq!(out["done"], json!([7]));
        assert_eq!(out["binIds"], json!({}));
        assert_eq!(bin_rows(&s, 7), 0);
    }

    #[tokio::test]
    async fn a_batch_delete_with_bad_items_is_invalid_params() {
        let _g = mock_graph_routed(vec![]);
        let s = st();
        for params in [
            json!({"accessToken": "tok"}),
            json!({"accessToken": "tok", "items": [{"uid": 7}]}),
            json!({"accessToken": "tok", "items": [{"uid": "x", "messageId": "m"}]}),
            json!({"accessToken": "tok", "items": [], "mode": "nonsense"}),
            json!({"items": [{"uid": 7, "messageId": "m7"}]}),
        ] {
            let resp = call(&s, "graph_delete_messages", params.clone()).await;
            assert_eq!(resp.error.as_ref().map(|e| e.code), Some(ipc::INVALID_PARAMS), "{params}");
        }
        let out = call(&s, "graph_delete_messages", json!({"accessToken": "tok", "items": []})).await.result.expect("success");
        assert_eq!(out, json!({"done": [], "failed": [], "binIds": {}}));
        assert!(test_graph_requests().is_empty());
    }

    /// One move lands, one finds the message gone from the source, two fail:
    /// each is reported, none stops the rest.
    #[tokio::test]
    async fn a_move_reports_done_gone_and_failed_per_message() {
        let _g = mock_graph_routed(vec![
            ("/me/messages/a/move", vec![(200, graph_message_json("a2").to_string())]),
            ("/me/messages/b/move", vec![not_found()]),
            ("/me/messages/c/move", vec![(500, json!({"error": {"code": "InternalServerError"}}).to_string())]),
            ("/me/messages/d/move", vec![(404, json!({"error": {"code": "ErrorFolderNotFound"}}).to_string())]),
        ]);
        let s = st();
        let resp = call(
            &s,
            "graph_move_emails",
            json!({"accessToken": "tok", "messageIds": ["a", "b", "c", "d"], "targetFolderId": "fld-archive"}),
        )
        .await;
        let out = resp.result.expect("a move answers success");
        assert_eq!(out["success"], json!(true));
        assert_eq!(out["moved"], json!(1));
        assert_eq!(out["done"], json!(["a"]));
        assert_eq!(out["gone"], json!(["b"]));
        let failed = out["failed"].as_array().unwrap();
        assert_eq!(failed.iter().map(|f| f["messageId"].clone()).collect::<Vec<_>>(), vec![json!("c"), json!("d")]);
        assert!(failed[0]["error"].as_str().unwrap().contains("500"));
        assert!(failed[1]["error"].as_str().unwrap().contains("ErrorFolderNotFound"));
    }

    #[tokio::test]
    async fn a_throttled_move_is_retried_and_lands() {
        let _g = mock_graph_routed(vec![("/me/messages/a/move", vec![throttled(), (200, graph_message_json("a2").to_string())])]);
        let s = st();
        let out = call(&s, "graph_move_emails", json!({"accessToken": "tok", "messageIds": ["a"], "targetFolderId": "f"}))
            .await
            .result
            .expect("success");
        assert_eq!(out["done"], json!(["a"]));
        assert_eq!(out["moved"], json!(1));
        assert_eq!(requests_to("/me/messages/a/move"), 2);
    }

    /// Graph ids are base64ish (`/`, `+`, `=`): the move escapes the id as
    /// the delete does, or `/` would split the path.
    #[tokio::test]
    async fn a_move_percent_encodes_the_message_id() {
        let _g = mock_graph_routed(vec![("/me/messages/AA%2Fx%2By%3D/move", vec![(200, graph_message_json("n").to_string())])]);
        let s = st();
        let out = call(&s, "graph_move_emails", json!({"accessToken": "tok", "messageIds": ["AA/x+y="], "targetFolderId": "f"}))
            .await
            .result
            .expect("success");
        assert_eq!(out["done"], json!(["AA/x+y="]));
        assert_eq!(requests_to("/me/messages/AA%2Fx%2By%3D/move"), 1);
    }

    /// The batch never has more than `BATCH_CONCURRENCY` (4) calls in flight,
    /// does reach it, and answers in input order.
    #[tokio::test]
    async fn a_batch_runs_at_most_four_at_once_and_answers_in_order() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let in_flight = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let out = super::run_batched((0..12u32).collect(), |n| {
            let (in_flight, peak) = (Arc::clone(&in_flight), Arc::clone(&peak));
            async move {
                let now = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(now, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                in_flight.fetch_sub(1, Ordering::SeqCst);
                (n, n * 2)
            }
        })
        .await;
        assert_eq!(peak.load(Ordering::SeqCst), 4);
        assert_eq!(out, (0..12u32).map(|n| (n, n * 2)).collect::<Vec<_>>());
    }

    #[tokio::test]
    async fn create_folder_returns_the_graph_folder() {
        let _g = mock_graph(vec![(200, graph_folder_json("fld-new", "Projects").to_string())]);
        let s = st();
        let resp = call(&s, "graph_create_folder", json!({"accessToken": "tok", "displayName": "Projects", "parentFolderId": null})).await;
        assert_eq!(resp.result.expect("success")["displayName"], json!("Projects"));
    }

    #[tokio::test]
    async fn rename_folder_succeeds_and_returns_null() {
        let _g = mock_graph(vec![(200, String::new())]);
        let s = st();
        let resp = call(&s, "graph_rename_folder", json!({"accessToken": "tok", "folderId": "fld-1", "displayName": "New Name"})).await;
        assert_eq!(resp.result, Some(Value::Null));
    }

    #[tokio::test]
    async fn move_folder_succeeds_and_returns_null() {
        let _g = mock_graph(vec![(200, String::new())]);
        let s = st();
        let resp = call(&s, "graph_move_folder", json!({"accessToken": "tok", "folderId": "fld-1", "destinationId": "fld-2"})).await;
        assert_eq!(resp.result, Some(Value::Null));
    }

    #[tokio::test]
    async fn delete_folder_succeeds_and_returns_null() {
        let _g = mock_graph(vec![(200, String::new())]);
        let s = st();
        let resp = call(&s, "graph_delete_folder", json!({"accessToken": "tok", "folderId": "fld-1"})).await;
        assert_eq!(resp.result, Some(Value::Null));
    }

    /// Network Activity: a Graph call is the account the app says it is for
    /// (`accountEmail`, scoped once in `server::handle_request`), and every
    /// "open message" request such a call makes carries it. A call that names
    /// no account is shown as none's. The mock's port is this module's alone
    /// and `TEST_LOCK` is held, so its newest event is the call just made.
    #[tokio::test]
    async fn a_graph_call_is_shown_as_the_account_it_names() {
        let raw = "From: a@b.com\r\nSubject: hi\r\n\r\nBody";
        let message = graph_message_json("m1").to_string();
        let _g = mock_graph(vec![(200, message.clone()), (200, raw.to_string()), (200, message)]);
        let s = st();
        let newest = || {
            mailvault_core::net_activity::snapshot()
                .into_iter()
                .find(|e| e.host == "127.0.0.1" && e.port == mock_server_port())
                .expect("the call was recorded")
        };
        let named = "outlook.person@example.test";
        for (method, params) in [
            ("graph_get_message", json!({"accessToken": "tok", "messageId": "m1", "accountEmail": named})),
            (
                "graph_cache_mime",
                json!({"accessToken": "tok", "messageId": "m1", "accountId": "acct1", "mailbox": "INBOX", "uid": 7, "accountEmail": named}),
            ),
        ] {
            let resp = crate::test_support::handle_request_for_test(&s, method, params).await;
            assert!(resp.result.is_some(), "{method}: {:?}", resp.error);
            let e = newest();
            assert_eq!(e.purpose, "open message", "{method}");
            assert_eq!(e.account.as_deref(), Some(named), "{method}");
        }

        let resp = crate::test_support::handle_request_for_test(&s, "graph_get_message", json!({"accessToken": "tok", "messageId": "m1"})).await;
        assert!(resp.result.is_some());
        assert_eq!(newest().account, None, "no account named, none shown");
    }

    #[tokio::test]
    async fn graph_get_mime_is_no_longer_routed_here() {
        let s = st();
        assert!(
            route(&s, "graph_get_mime", &json!({"accessToken": "tok", "messageId": "m1"}), json!(1)).await.is_none(),
            "graph_get_mime is dead (0 callers) and was deleted, not ported"
        );
    }

    #[tokio::test]
    async fn another_domains_method_is_not_routed_here() {
        let s = st();
        assert!(route(&s, "imap_get_mailboxes", &json!({}), json!(1)).await.is_none());
    }

    // ── S7: the ordinary Graph body unit ──

    fn graph_row() -> Value {
        json!({"id": "acct1", "email": "a@example.test", "authType": "oauth2", "oauth2Transport": "graph",
            "imapHost": "outlook.office365.com", "imapPort": 993, "imapSecure": true})
    }

    /// The account, its connection (token resolved natively) and the pass spec a queue
    /// derived for `uid` would carry.
    fn graph_unit(s: &Arc<DaemonState>, uid: u32) -> (crate::ordinary_runner::Spec, crate::imap::ImapConfig) {
        std::fs::write(s.app_dir.join("accounts.json"), json!([graph_row(), {"id": "other"}]).to_string()).unwrap();
        s.account_lifecycle.seed(&mailvault_core::accounts_doc::list(&mailvault_core::accounts_doc::shared(&s.app_dir)).unwrap());
        let mut config = crate::credentials::config_from_record(&graph_row()).unwrap();
        config.access_token = Some("tok".into());
        let spec = crate::ordinary_runner::Spec { account_id: "acct1".into(), mailbox: "INBOX".into(),
            stamp: s.account_lifecycle.capture("acct1").unwrap(), origin_hash: mailvault_core::bulk_worker::origin_hash(&config),
            identity: None, uids: vec![uid] };
        (spec, config)
    }

    fn seed_ledger(s: &Arc<DaemonState>, entries: Value) {
        let dir = s.data_dir.join("email_cache").join(mailvault_core::header_cache::cache_base_name("acct1", "INBOX"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(mailvault_core::graph_ledger::LEDGER_FILE), entries.to_string()).unwrap();
    }

    fn vault_uids(s: &Arc<DaemonState>) -> Vec<u32> {
        let cur = mailvault_core::vault_files::cur_path(&s.data_dir, "acct1", "INBOX");
        let mut uids: Vec<u32> = std::fs::read_dir(cur).into_iter().flatten().flatten()
            .filter_map(|e| e.file_name().to_string_lossy().split(|c: char| !c.is_ascii_digit()).next()?.parse().ok()).collect();
        uids.sort_unstable();
        uids
    }

    fn queued_responses() -> usize { QUEUE.lock().unwrap().len() }

    const MIME: &str = "From: a@b.com\r\nSubject: s\r\nDate: Thu, 01 Jan 2026 12:00:00 +0000\r\nMessage-ID: <g@x>\r\n\r\nbody";

    #[tokio::test]
    async fn s7_a_graph_unit_stores_the_message_its_ledger_names_and_no_other() {
        let _g = mock_graph(vec![(200, MIME.into())]);
        let s = st();
        let (spec, config) = graph_unit(&s, 7);
        seed_ledger(&s, json!({"7": "gid-7", "8": "gid-8"}));
        let outcome = crate::ordinary_runner::run_body_unit(&s, &spec, &config, 7).await;
        assert_eq!(outcome, crate::ordinary_runner::BodyUnitOutcome::Stored);
        assert_eq!(vault_uids(&s), vec![7], "uid 8 of the same ledger and the same number elsewhere stay untouched");
        assert_eq!(queued_responses(), 0, "exactly one MIME request was made");
    }

    #[tokio::test]
    async fn s7_a_missing_ledger_mapping_fetches_no_arbitrary_message() {
        let _g = mock_graph(vec![(200, MIME.into())]);
        let s = st();
        let (spec, config) = graph_unit(&s, 99);
        seed_ledger(&s, json!({"7": "gid-7"}));
        let outcome = crate::ordinary_runner::run_body_unit(&s, &spec, &config, 99).await;
        assert_eq!(outcome, crate::ordinary_runner::BodyUnitOutcome::PolicySkipped);
        assert_eq!(queued_responses(), 1, "no Graph request was made for an unmapped uid");
        assert!(vault_uids(&s).is_empty());
    }

    #[tokio::test]
    async fn s7_graph_not_found_is_gone_and_a_server_error_is_retried() {
        let s = st();
        let (spec, config) = graph_unit(&s, 7);
        seed_ledger(&s, json!({"7": "gid-7"}));
        {
            let _g = mock_graph(vec![(404, "{}".into())]);
            let gone = crate::ordinary_runner::run_body_unit(&s, &spec, &config, 7).await;
            assert_eq!(gone, crate::ordinary_runner::BodyUnitOutcome::Gone);
        }
        {
            let _g = mock_graph(vec![(500, "{}".into())]);
            let failed = crate::ordinary_runner::run_body_unit(&s, &spec, &config, 7).await;
            assert!(matches!(failed, crate::ordinary_runner::BodyUnitOutcome::Retryable(_)), "{failed:?}");
        }
        assert!(vault_uids(&s).is_empty());
    }

    #[tokio::test]
    async fn s7_an_absent_token_is_retried_without_any_provider_call_and_a_retired_source_publishes_nothing() {
        let _g = mock_graph(vec![(200, MIME.into())]);
        let s = st();
        let (spec, config) = graph_unit(&s, 7);
        seed_ledger(&s, json!({"7": "gid-7"}));
        let mut tokenless = config.clone();
        tokenless.access_token = None;
        let outcome = crate::ordinary_runner::run_body_unit(&s, &spec, &tokenless, 7).await;
        assert_eq!(outcome, crate::ordinary_runner::BodyUnitOutcome::Retryable("errors.syncCredentialsMissing".into()));
        assert_eq!(queued_responses(), 1);
        retire_acct1(&s).await;
        let retired = crate::ordinary_runner::run_body_unit(&s, &spec, &config, 7).await;
        assert_eq!(retired, crate::ordinary_runner::BodyUnitOutcome::Retired);
        assert_eq!(queued_responses(), 1, "a retired lifetime made no request");
        assert!(vault_uids(&s).is_empty());
    }

    #[tokio::test]
    async fn s7_a_graph_account_edited_after_the_queue_was_derived_is_retired_before_any_request() {
        let _g = mock_graph(vec![(200, MIME.into())]);
        let s = st();
        let (spec, config) = graph_unit(&s, 7);
        seed_ledger(&s, json!({"7": "gid-7"}));
        let mut edited = graph_row();
        edited["email"] = json!("someone-else@example.test");
        std::fs::write(s.app_dir.join("accounts.json"), json!([edited, {"id": "other"}]).to_string()).unwrap();
        let outcome = crate::ordinary_runner::run_body_unit(&s, &spec, &config, 7).await;
        assert_eq!(outcome, crate::ordinary_runner::BodyUnitOutcome::Retired);
        assert_eq!(queued_responses(), 1, "no request for a queue derived under another account");
        assert!(vault_uids(&s).is_empty());
    }
}
