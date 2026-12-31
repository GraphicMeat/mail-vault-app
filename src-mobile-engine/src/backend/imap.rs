//! [`Backend`] over IMAP, through mailvault-core. One signed-in session per backend; every method
//! runs core's futures on the calling thread through [`crate::net::block_on`].

use super::{ApplyOutcome, Arrivals, Backend, BeforeWire, Change, DeletePlan, FolderInfo, Found, FolderRow, Flags, Header, Identity, Moved, RawBody, Selected, SendFail, SendOutcome, Watch, Window, STOP_CHECK};
use crate::accounts::{load_account, map_error, Code};
use crate::actions::Kind;
use crate::db::Shared;
use crate::net::{block_on, block_on_until_stop};
use crate::secrets::Credential;
use crate::sync::{self, Fail};
use mailvault_core::abd::ops::Caps;
use mailvault_core::app_db::follow_up::{FollowUp, Outcome as ReplyOutcome};
use mailvault_core::follow_up::imap_check;
use mailvault_core::actions::policy::{delete_disposition, imap_trash_place, DeleteDisposition, FolderRole, WithoutTrash};
use mailvault_core::imap::async_imap::extensions::idle::IdleResponse;
use mailvault_core::imap::{self, abd_cmds, ImapPool, ImapSession, PartInfo, ServerSearch};
use mailvault_core::send::classify::classify;
use mailvault_core::send::sent_policy::{sent_copy_policy, SentCopy};
use mailvault_core::smtp::{self, OutgoingEmail};
use rusqlite::OptionalExtension;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use mailvault_core::clock::DAY_MS;
/// Most candidates one lookup by sender hands back (newest first).
const FIND_CAP: usize = 50;

/// What signing in to an account takes: core's settings and the account's secrets (kept only to
/// scrub them out of an error before that error is logged). The one place the engine builds a
/// session's settings from an account row and its stored [`Credential`]; `Fail::Gone` when the
/// account does not exist.
struct SessionConfig {
    config: imap::ImapConfig,
    secrets: Vec<String>,
    /// The access token an OAuth account signs in with; `None` for a password account.
    oauth_token: Option<String>,
}

impl SessionConfig {
    /// Removes every secret from a failure's log text. Core's text names the address, never the
    /// secret; this is the belt to that brace.
    fn scrub(&self, f: Fail) -> Fail {
        scrub(&self.secrets, f)
    }
}

fn scrub(secrets: &[String], f: Fail) -> Fail {
    match f {
        Fail::Code(code, why) => Fail::Code(code, mailvault_core::secret_scrub::scrub(&why, &secrets.iter().map(String::as_str).collect::<Vec<_>>())),
        other => other,
    }
}

fn session_config(shared: &Shared, account: &str, refused: Option<&str>) -> Result<SessionConfig, Fail> {
    let Some(acct) = load_account(shared, account)? else {
        return Err(Fail::Gone);
    };
    let mut cred = match shared.read_secret(account, "the account's credentials", "an IMAP connection") {
        Ok(Some(s)) => Credential::parse(&s),
        // Without tokens `access_token` below asks for a new sign-in.
        Ok(None) if acct.auth == "oauth2" => Credential::default(),
        Ok(None) => return Err(Fail::Code(Code::AuthFailed, "no secret stored for the account".into())),
        Err(e) => return Err(Fail::Code(Code::Invalid, format!("secret store: {e}"))),
    };
    if acct.auth == "oauth2" {
        // Never the stored token as is: a fresh one, refreshed when it is about to expire (and
        // refused with `Fail::auth()` once the grant is gone). `refused` is the token the server
        // just turned away, which forces a refresh unless another caller already did one.
        cred.access = Some(match refused {
            None => crate::oauth::access_token(shared, account)?,
            Some(t) => crate::oauth::access_token_after_refusal(shared, account, t)?,
        });
    }
    let config = crate::net::core_config(&acct, &cred).map_err(|e| Fail::Code(Code::Invalid, e))?;
    let oauth_token = if acct.auth == "oauth2" { cred.access.clone() } else { None };
    Ok(SessionConfig { config, secrets: cred.secrets().into_iter().map(String::from).collect(), oauth_token })
}

pub(crate) struct ImapBackend {
    session: Option<ImapSession>,
    /// Outlives the session it made; holds the server's CAPABILITY from the sign-in.
    pool: ImapPool,
    secrets: Vec<String>,
    /// CAPABILITY, asked once per session, on the first action.
    caps: Option<Caps>,
    /// The settings the session signed in with; a send's SMTP side uses them too.
    config: imap::ImapConfig,
    /// The last no-IDLE poll's STATUS ([`ImapBackend::poll_change`]).
    polled: Option<Polled>,
    account: String,
}

impl ImapBackend {
    /// Signs in to `account`. An OAuth account whose token the server refuses (revoked or expired
    /// early) gets one refresh and one more try; a grant the provider refuses too ends as
    /// [`Fail::auth`].
    pub(crate) fn open(shared: &Shared, account: &str) -> Result<ImapBackend, Fail> {
        let sc = session_config(shared, account, None)?;
        let out = match Self::sign_in(sc) {
            Err((Fail::Code(Code::AuthFailed, _), Some(token))) => {
                let sc = session_config(shared, account, Some(&token))?;
                match Self::sign_in(sc) {
                    // Refused with a token minted just now: the grant is fine but the mailbox
                    // will not take it. Parked after a few such attempts in a row.
                    Err((f @ Fail::Code(Code::AuthFailed, _), Some(fresh))) => {
                        Err(crate::oauth::fresh_token_refused(shared, account, &fresh).unwrap_or(f))
                    }
                    other => other.map_err(|(f, _)| f),
                }
            }
            other => other.map_err(|(f, _)| f),
        };
        out.map(|mut b| {
            crate::oauth::sign_in_worked(shared, account);
            b.account = account.to_string();
            b
        })
    }

    /// One sign-in; a failure comes back scrubbed, with the OAuth token it used.
    fn sign_in(sc: SessionConfig) -> Result<ImapBackend, (Fail, Option<String>)> {
        let pool = ImapPool::new();
        let Some(signed_in) = block_on_until_stop(imap::create_imap_session(&sc.config, &pool)) else {
            return Err((Fail::cancelled(), None));
        };
        match signed_in {
            Ok(session) => {
                Ok(ImapBackend {
                    session: Some(session),
                    pool,
                    secrets: sc.secrets,
                    caps: None,
                    config: sc.config,
                    polled: None,
                    account: String::new(),
                })
            }
            Err(e) => Err((sc.scrub(Fail::from(e)), sc.oauth_token)),
        }
    }

    fn session(&mut self) -> &mut ImapSession {
        self.session.as_mut().expect("imap session is held until drop")
    }

    /// Runs one step on the session; its failure comes back scrubbed.
    fn step<T>(&mut self, f: impl AsyncFnOnce(&mut ImapSession) -> Result<T, Fail>) -> Result<T, Fail> {
        let Some(out) = block_on_until_stop(f(self.session())) else {
            // Closed, not signed out: a LOGOUT would wait behind the command given up.
            self.session = None;
            return Err(Fail::cancelled());
        };
        out.map_err(|e| scrub(&self.secrets, e))
    }
}

impl Drop for ImapBackend {
    fn drop(&mut self) {
        if let Some(mut session) = self.session.take() {
            let _ = block_on(async move { session.logout().await });
        }
    }
}

fn check_validity(got: Option<u32>, folder: &FolderRow) -> Result<(), Fail> {
    if got.map(i64::from) == folder.uid_validity && got.is_some() {
        Ok(())
    } else {
        // The next pass sees the new value and wipes.
        Err(Fail::Code(Code::Invalid, format!("UIDVALIDITY of {} changed during sync", folder.path)))
    }
}

/// Core's rendering of a command the server answered with a tagged NO or BAD: async-imap's
/// `no response: …` / `bad response: …`, or core's own `… failed: No …` / `… failed: Bad …` where it
/// reads the tag itself (COPYUID, SEARCH).
fn is_tagged_refusal(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("no response:") || lower.contains("bad response:") || err.contains("failed: No ") || err.contains("failed: Bad ")
}

/// An IMAP step's failure: only the server's tagged NO or BAD (and not one the network, a
/// timeout or the sign-in explains) becomes [`ApplyOutcome::Refused`]. Anything else, including a
/// transport error whose words no needle knows, stays a failure: retried with backoff, never
/// dropped, since three of them would otherwise throw away a delete the user made.
pub(crate) fn refused_or_fail(err: String) -> Result<ApplyOutcome, Fail> {
    if map_error(&err) == Code::Invalid && is_tagged_refusal(&err) {
        Ok(ApplyOutcome::Refused(err))
    } else {
        Err(Fail::from(err))
    }
}

/// After a failed SELECT or MOVE: `Ok(true)` when `path` is really gone, which only the server's
/// answer (not the network) followed by a whole LIST (one that includes INBOX) without it proves;
/// `Ok(false)` when the server refused but still lists the folder. A network failure stays one.
async fn confirm_folder_gone(session: &mut ImapSession, path: &str, err: &str) -> Result<bool, Fail> {
    if map_error(err) != Code::Invalid || !is_tagged_refusal(err) {
        return Err(Fail::from(err.to_string()));
    }
    let boxes = imap::list_mailboxes(session).await?;
    let whole = boxes.iter().any(|b| sync::is_inbox(&b.path));
    let listed = boxes.iter().any(|b| b.path == path || (sync::is_inbox(path) && sync::is_inbox(&b.path)));
    if !whole {
        // A short LIST proves nothing either way.
        return Err(Fail::from(err.to_string()));
    }
    Ok(!listed)
}

async fn parts_in(session: &mut ImapSession, folder: &FolderRow, uid: u32) -> Result<Option<Vec<PartInfo>>, Fail> {
    let (parts, validity) = imap::fetch_parts(session, &folder.path, uid).await?;
    let Some(parts) = parts else {
        return Ok(None);
    };
    if validity.map(i64::from) != folder.uid_validity {
        return Ok(None);
    }
    Ok(Some(parts))
}

/// One body part as text: `Ok(Some(None))` when there is no such part, `Ok(None)` when the uid
/// went away between the BODYSTRUCTURE and the part.
async fn read_part(session: &mut ImapSession, folder: &str, uid: u32, part: Option<&PartInfo>) -> Result<Option<Option<String>>, Fail> {
    let Some(part) = part else {
        return Ok(Some(None));
    };
    let bytes = imap::fetch_section(session, folder, uid, &part.section).await?;
    Ok(bytes.map(|b| Some(imap::parts::decode_text(&b, part.charset.as_deref()))))
}

/// Core's delete rule (`actions::policy`) for `path`, against the folder core's delete would move
/// to (`resolve_trash_path`). A LIST failure is a `Fail`.
async fn delete_plan_in(session: &mut ImapSession, path: &str) -> Result<DeletePlan, Fail> {
    let trash = imap::resolve_trash_path(session).await?;
    let permanent =
        delete_disposition(FolderRole::of(path, None), imap_trash_place(path, trash.as_deref()), WithoutTrash::MoveToTrash) == DeleteDisposition::Permanent;
    Ok(DeletePlan { permanent, trash })
}

/// The message in `path` whose Message-ID is exactly `message_id` (core's exact lookup), or proof
/// that the folder is gone.
async fn find_in(session: &mut ImapSession, path: &str, message_id: &str) -> Result<Found, Fail> {
    match abd_cmds::uids_by_message_id(session, path, message_id).await {
        Ok(uids) if uids.is_empty() => Ok(Found::Absent),
        Ok(uids) => Ok(Found::Here(uids.into_iter().rev().map(|u| u.to_string()).collect())),
        Err(e) => {
            if confirm_folder_gone(session, path, &e).await? {
                return Ok(Found::FolderGone);
            }
            Err(Fail::from(e))
        }
    }
}

/// The IMAP flags a recovered message is appended with.
fn flag_list(flags: Flags) -> String {
    let mut out = Vec::new();
    if flags.seen {
        out.push("\\Seen");
    }
    if flags.flagged {
        out.push("\\Flagged");
    }
    if flags.answered {
        out.push("\\Answered");
    }
    out.join(" ")
}

async fn apply_in(
    session: &mut ImapSession,
    caps: &Caps,
    folder: &FolderRow,
    kind: Kind,
    uids: &[u32],
    target: Option<&str>,
    plan: Option<&DeletePlan>,
    before_wire: BeforeWire<'_>,
) -> Result<ApplyOutcome, Fail> {
    let path = folder.path.as_str();
    let mbox = match imap::select_mailbox(session, path).await {
        Ok(m) => m,
        Err(e) => {
            if confirm_folder_gone(session, path, &e).await? {
                return Ok(ApplyOutcome::FolderGone);
            }
            return Ok(ApplyOutcome::Refused(e));
        }
    };
    if let Some(v) = folder.uid_validity {
        if mbox.uid_validity.map(i64::from) != Some(v) {
            return Ok(ApplyOutcome::OtherGeneration);
        }
    }
    // Absence is proven by the server's tagged answer, never inferred: a STORE or MOVE on a uid
    // that is gone answers OK too.
    let found: HashSet<u32> = match abd_cmds::uid_search(session, path, &format!("UID {}", sync::uid_list(uids))).await {
        Ok(f) => f.into_iter().collect(),
        Err(e) => return refused_or_fail(e),
    };
    let (present, gone): (Vec<u32>, Vec<u32>) = uids.iter().partition(|u| found.contains(u));
    if present.is_empty() {
        return Ok(ApplyOutcome::NonePresent);
    }
    let mut moved = None;
    match kind {
        Kind::Seen | Kind::Unseen | Kind::Flag | Kind::Unflag | Kind::Answered => {
            let flag = match kind {
                Kind::Seen | Kind::Unseen => "\\Seen",
                Kind::Answered => "\\Answered",
                _ => "\\Flagged",
            };
            let op = if kind.value() == 1 { "add" } else { "remove" };
            for uid in &present {
                if let Err(e) = imap::set_flags(session, path, *uid, &[flag.to_string()], op).await {
                    return refused_or_fail(e);
                }
            }
        }
        Kind::Delete | Kind::Purge => {
            // The plan the bin captured for, else core's delete rule now (`delete_plan_in`).
            let DeletePlan { permanent, trash } = match plan {
                Some(p) => p.clone(),
                None => delete_plan_in(session, path).await?,
            };
            let expected = folder.uid_validity.map(|v| v as u32);
            before_wire()?;
            for uid in &present {
                // To the Trash just resolved: no LIST per uid.
                match imap::delete_email_in(session, path, *uid, permanent, caps.uidplus, expected, trash.as_deref()).await {
                    Ok(_) => {}
                    Err(e) if e == "errors.bulkIdentityChanged" => return Ok(ApplyOutcome::OtherGeneration),
                    Err(e) => return refused_or_fail(e),
                }
            }
        }
        Kind::Move => {
            let Some(target) = target else {
                return Ok(ApplyOutcome::FolderGone);
            };
            before_wire()?;
            match imap::move_uids(session, path, target, &present, caps.move_cmd, caps.uidplus).await {
                Ok(out) => {
                    // COPYUID pairs the source set, ascending, with the new uids in order.
                    if let Some(new) = out.new_uids.filter(|n| n.len() == present.len()) {
                        let uid_validity = abd_cmds::uid_validity(session, target).await.ok().flatten().map(i64::from);
                        moved = Some(Moved { pairs: present.iter().copied().zip(new).collect(), uid_validity });
                    }
                }
                Err(e) => {
                    if confirm_folder_gone(session, target, &e).await? {
                        return Ok(ApplyOutcome::FolderGone);
                    }
                    return Ok(ApplyOutcome::Refused(e));
                }
            }
        }
    }
    Ok(ApplyOutcome::Done { gone, moved, kept: Vec::new() })
}

impl ImapBackend {
    /// A server without IDLE: a STATUS of `folder` every `watch.poll`, a change when its counts
    /// or next uid moved. The first one is held against what the last sync stored, so mail that
    /// came in before the watch began is not taken as the baseline.
    fn poll_change(&mut self, folder: &FolderRow, watch: &Watch) -> Result<Change, Fail> {
        if self.polled.is_none() {
            let now = self.status(&folder.path)?;
            self.polled = Some(now);
            let stored: Option<(Option<i64>, Option<i64>, i64)> = watch.shared.read(|c| {
                c.query_row(
                    "SELECT uid_validity, uid_next, total FROM folders WHERE account_id = ?1 AND path = ?2",
                    (&self.account, &folder.path),
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
            })?;
            let (validity, next, total) = (now.0.map(i64::from), now.1.map(i64::from), i64::from(now.2));
            if stored != Some((validity, next, total)) {
                return Ok(Change::Changed);
            }
        }
        if !watch.nap(watch.poll) {
            return Ok(Change::Quiet);
        }
        let now = self.status(&folder.path)?;
        Ok(if self.polled.replace(now) == Some(now) { Change::Quiet } else { Change::Changed })
    }

    /// `(UIDVALIDITY, UIDNEXT, MESSAGES, UNSEEN)` of `path`.
    fn status(&mut self, path: &str) -> Result<Polled, Fail> {
        self.step(async |session| {
            let st = imap::mailbox_status(session, path, false).await?;
            Ok((st.uid_validity, st.uid_next, st.messages, st.unseen))
        })
    }
}

/// What a no-IDLE poll compares: `(UIDVALIDITY, UIDNEXT, MESSAGES, UNSEEN)`.
type Polled = (Option<u32>, Option<u32>, u32, Option<u32>);

/// The longest a stop waits for the server's answer to DONE.
const DONE_WAIT_STOPPING: Duration = Duration::from_secs(1);
/// The longest DONE may take after a change or before a re-issue (a slow link, not a dead one).
const DONE_WAIT: Duration = Duration::from_secs(20);

impl Backend for ImapBackend {
    fn folders(&mut self) -> Result<Vec<FolderInfo>, Fail> {
        self.folders_until(&|| false)
    }

    fn folders_until(&mut self, stop: &dyn Fn() -> bool) -> Result<Vec<FolderInfo>, Fail> {
        let condstore = block_on(self.pool.has_capability(&self.config, "CONDSTORE"));
        self.step(async |session| {
            let infos = imap::list_mailboxes(session).await?;
            let mut counts: HashMap<String, imap::MailboxStatus> = HashMap::new();
            for m in infos.iter().filter(|m| !m.noselect) {
                if stop() {
                    break;
                }
                for s in imap::mailbox_statuses(session, std::slice::from_ref(&m.path), condstore).await? {
                    counts.insert(s.path.clone(), s);
                }
            }
            Ok(infos
                .iter()
                .map(|m| FolderInfo {
                    path: m.path.clone(),
                    name: m.name.clone(),
                    special_use: m.special_use.clone(),
                    delimiter: m.delimiter.clone(),
                    noselect: m.noselect,
                    counts: counts.get(&m.path).map(|s| (s.unseen.unwrap_or(0) as i64, s.messages as i64)),
                    modseq: counts.get(&m.path).and_then(|s| s.highest_modseq).map(|n| n as i64),
                })
                .collect())
        })
    }

    fn select(&mut self, folder: &str) -> Result<Selected, Fail> {
        self.step(async |session| {
            let mbox = imap::select_mailbox(session, folder).await?;
            let validity = mbox.uid_validity.ok_or_else(|| Fail::from(format!("SELECT {folder}: no UIDVALIDITY")))?;
            Ok(Selected { uid_validity: validity as i64, uid_next: mbox.uid_next.map(i64::from), total: mbox.exists as i64, modseq: mbox.highest_modseq.filter(|n| *n > 0).map(|n| n as i64) })
        })
    }

    fn window(&mut self, folder: &str, window_start_ms: i64) -> Result<Window, Fail> {
        self.step(async |session| {
            let uids = abd_cmds::uid_search(session, folder, &sync::since_criteria(window_start_ms)).await?;
            let unseen = abd_cmds::uid_search(session, folder, "UNSEEN").await?.len() as i64;
            Ok(Window { uids, unseen })
        })
    }

    /// `UID SEARCH UID n:*` above the newest uid held, after a SELECT that proves the generation.
    /// `n:*` names the last message even when its uid is below `n`, so only uids above it count.
    fn arrivals(&mut self, folder: &FolderRow, newest_uid: u32, _newest_ms: i64) -> Result<Option<Arrivals>, Fail> {
        self.step(async |session| {
            let validity = abd_cmds::uid_validity(session, &folder.path).await?;
            if validity.map(i64::from) != folder.uid_validity || validity.is_none() {
                return Ok(None);
            }
            let from = newest_uid.saturating_add(1);
            let uids = abd_cmds::uid_search(session, &folder.path, &format!("UID {from}:*")).await?;
            let mut uids: Vec<u32> = uids.into_iter().filter(|u| *u > newest_uid).collect();
            uids.sort_unstable();
            Ok(Some(Arrivals::all(uids)))
        })
    }

    fn headers(&mut self, folder: &FolderRow, uids: &[u32]) -> Result<Vec<Header>, Fail> {
        self.step(async |session| {
            let ((headers, _), got) = imap::fetch_headers_by_uids_bound(session, &folder.path, uids).await?;
            check_validity(got, folder)?;
            Ok(headers)
        })
    }

    fn flags(&mut self, folder: &FolderRow, uids: &[u32]) -> Result<Vec<(u32, Flags)>, Fail> {
        let Some(from) = uids.iter().copied().min() else {
            // `UID FETCH n:*` on an empty mailbox is an error on some servers: ask nothing.
            return Ok(Vec::new());
        };
        let wanted: HashSet<u32> = uids.iter().copied().collect();
        self.step(async |session| {
            let (got, flags) = imap::uid_flags_from_in_generation(session, &folder.path, from).await?;
            check_validity(got, folder)?;
            Ok(flags.iter().filter(|(uid, _)| wanted.contains(uid)).map(|(uid, fl)| (*uid, Flags::of(fl))).collect())
        })
    }

    fn older_flags(&mut self, folder: &FolderRow, uids: &[u32]) -> Result<Vec<(u32, Flags)>, Fail> {
        self.step(async |session| {
            let (got, flags) = imap::uid_flags_in_generation(session, &folder.path, uids).await?;
            check_validity(got, folder)?;
            Ok(flags.iter().map(|(uid, fl)| (*uid, Flags::of(fl))).collect())
        })
    }

    /// `UID SEARCH` with core's keys (`ServerSearch::criteria`), then the headers of the newest `limit` hits, whose SELECT proves the generation.
    fn search(&mut self, folder: &FolderRow, search: &ServerSearch<'_>, limit: usize) -> Result<Vec<Header>, Fail> {
        let keys = search.criteria();
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let criteria = keys.join(" ");
        self.step(async |session| {
            let found = abd_cmds::uid_search(session, &folder.path, &criteria).await?;
            // Ascending: the newest are the last.
            let newest = &found[found.len().saturating_sub(limit)..];
            let ((mut headers, _), got) = imap::fetch_headers_by_uids_bound(session, &folder.path, newest).await?;
            check_validity(got, folder)?;
            headers.sort_by_key(|h| std::cmp::Reverse(h.uid));
            Ok(headers)
        })
    }

    fn parts(&mut self, folder: &FolderRow, uid: u32) -> Result<Option<Vec<PartInfo>>, Fail> {
        self.step(async |session| parts_in(session, folder, uid).await)
    }

    /// Core's `follow_up::imap_check::check`, the daemon's own: INBOX and the `\All`,
    /// `\Archive` and `\Trash` folders searched for a reply, then the Sent copy by Message-ID.
    fn reply_check(&mut self, row: &FollowUp, own: &[String], cache_miss: bool) -> Result<ReplyOutcome, Fail> {
        self.step(async |session| Ok(imap_check::check(session, row, own, cache_miss).await.map(|(outcome, _)| outcome)?))
    }

    fn body(&mut self, folder: &FolderRow, uid: u32) -> Result<Option<RawBody>, Fail> {
        self.step(async |session| {
            let Some(parts) = parts_in(session, folder, uid).await? else {
                return Ok(None);
            };
            let (html_part, text_part) = crate::body::body_part_infos(&parts);
            let Some(html) = read_part(session, &folder.path, uid, html_part).await? else {
                return Ok(None);
            };
            let Some(text) = read_part(session, &folder.path, uid, text_part).await? else {
                return Ok(None);
            };
            Ok(Some(RawBody { parts, html, text, attachments_unknown: false, truncated: false, subject: None }))
        })
    }

    fn part_range(&mut self, folder: &FolderRow, uid: u32, section: &str, offset: u64, len: u32) -> Result<Option<Vec<u8>>, Fail> {
        self.step(async |session| Ok(imap::fetch_selected_section_range(session, &folder.path, uid, section, offset, len).await?))
    }

    fn apply(
        &mut self,
        folder: &FolderRow,
        kind: Kind,
        uids: &[u32],
        target: Option<&str>,
        plan: Option<&DeletePlan>,
        before_wire: BeforeWire<'_>,
    ) -> Result<ApplyOutcome, Fail> {
        let caps = match self.caps.clone() {
            Some(c) => c,
            None => {
                let c = self.step(async |session| Ok(abd_cmds::capabilities(session).await?))?;
                self.caps = Some(c.clone());
                c
            }
        };
        self.step(async |session| apply_in(session, &caps, folder, kind, uids, target, plan, before_wire).await)
    }

    fn delete_plan(&mut self, folder: &FolderRow) -> Result<DeletePlan, Fail> {
        self.step(async |session| delete_plan_in(session, &folder.path).await)
    }

    fn raw(&mut self, folder: &FolderRow, uid: u32) -> Result<Option<Vec<u8>>, Fail> {
        self.step(async |session| {
            // On the SELECT that gives the uid its meaning: another generation names nothing.
            let out = match folder.uid_validity {
                Some(v) => abd_cmds::fetch_raw_identified(session, &folder.path, uid, v as u32, None).await,
                None => abd_cmds::fetch_raw(session, &folder.path, uid).await,
            };
            match out {
                Ok(m) => Ok(m.map(|m| m.raw)),
                Err(e) if e.starts_with(abd_cmds::VALIDITY_CHANGED) => Ok(None),
                Err(e) => Err(Fail::from(e)),
            }
        })
    }

    fn find_message_id(&mut self, folder: &str, message_id: &str) -> Result<Found, Fail> {
        self.step(async |session| find_in(session, folder, message_id).await)
    }

    fn find_by_sender(&mut self, folder: &str, from: &str, date_secs: i64) -> Result<Option<Found>, Fail> {
        let from = from.trim();
        // Only what a quoted IMAP string carries as is; anything else cannot be asked for.
        if from.is_empty() || !from.is_ascii() || from.contains(['"', '\\', '\r', '\n']) {
            return Ok(None);
        }
        // INTERNALDATE is a whole day in the server's zone: a day either side of the upload's.
        let ms = date_secs.saturating_mul(1000);
        let since = sync::since_criteria(ms - DAY_MS);
        let before = sync::since_criteria(ms + 2 * DAY_MS).replacen("SINCE", "BEFORE", 1);
        let criteria = format!("{since} {before} FROM \"{from}\"");
        let path = folder.to_string();
        self.step(async |session| match abd_cmds::uid_search(session, &path, &criteria).await {
            Ok(uids) if uids.is_empty() => Ok(Some(Found::Absent)),
            Ok(uids) => Ok(Some(Found::Here(uids.into_iter().rev().take(FIND_CAP).map(|u| u.to_string()).collect()))),
            Err(e) => {
                if confirm_folder_gone(session, &path, &e).await? {
                    return Ok(Some(Found::FolderGone));
                }
                Err(Fail::from(e))
            }
        })
    }

    fn found_header(&mut self, folder: &str, handle: &str) -> Result<Option<Header>, Fail> {
        let uid: u32 = handle.parse().map_err(|_| Fail::Code(Code::Invalid, format!("not a uid: {handle}")))?;
        self.step(async |session| {
            let ((headers, _), _) = imap::fetch_headers_by_uids_bound(session, folder, &[uid]).await?;
            Ok(headers.into_iter().find(|h| h.uid == uid))
        })
    }

    fn ensure_snoozed(&mut self) -> Result<String, Fail> {
        self.step(async |session| Ok(imap::ensure_snoozed_mailbox(session).await?))
    }

    fn unsee_found(&mut self, folder: &str, handle: &str) -> Result<(), Fail> {
        let uid: u32 = handle.parse().map_err(|_| Fail::Code(Code::Invalid, format!("not a uid: {handle}")))?;
        self.apply(&FolderRow::new(folder, None), Kind::Unseen, &[uid], None, None, &mut || Ok(())).map(|_| ())
    }

    fn create_folder(&mut self, path: &str) -> Result<(), Fail> {
        self.step(async |session| Ok(imap::create_mailbox(session, path).await?))
    }

    fn rename_folder(&mut self, from: &str, to: &str) -> Result<(), Fail> {
        self.step(async |session| Ok(imap::rename_mailbox(session, from, to).await?))
    }

    fn delete_folders(&mut self, paths: &[String]) -> Result<(), Fail> {
        self.step(async |session| {
            imap::delete_mailbox(session, paths).await?;
            Ok(())
        })
    }

    fn move_found(&mut self, from: &str, handle: &str, to: &str) -> Result<(), Fail> {
        let uid: u32 = handle.parse().map_err(|_| Fail::Code(Code::Invalid, format!("not a uid: {handle}")))?;
        let caps = match self.caps.clone() {
            Some(c) => c,
            None => {
                let c = self.step(async |session| Ok(abd_cmds::capabilities(session).await?))?;
                self.caps = Some(c.clone());
                c
            }
        };
        self.step(async |session| {
            imap::move_uids(session, from, to, &[uid], caps.move_cmd, caps.uidplus).await?;
            Ok(())
        })
    }

    fn append(&mut self, folder: &str, raw: &[u8], flags: Flags, _staged: Option<&str>, _on_staged: &mut dyn FnMut(&str) -> Result<(), Fail>) -> Result<bool, Fail> {
        let flags = flag_list(flags);
        let date = imap::internal_date_from_raw(raw);
        self.step(async |session| match imap::append_email(session, folder, raw, &flags, date.as_deref()).await {
            Ok(_) => Ok(true),
            Err(e) => {
                if confirm_folder_gone(session, folder, &e).await? {
                    return Ok(false);
                }
                Err(Fail::from(e))
            }
        })
    }

    fn send(&mut self, email: &OutgoingEmail, from: &Identity) -> Result<SendOutcome, SendFail> {
        let config = &super::sending_as(self.config.clone(), from);
        let built = smtp::build_mime(config, email)
            .map_err(|e| SendFail::unsent(scrub(&self.secrets, Fail::Code(Code::Invalid, e)), true))?;
        // Phased: core says whether a failure came before or after the point of no return, which
        // its message text alone cannot (a connect timeout and a lost final reply read the same).
        match block_on(smtp::send_built_phased(config, email, built)) {
            // Core's Sent copy rule: over SMTP the copy is appended, Gmail included.
            Ok(sent) => Ok(SendOutcome { server_saved_sent: sent_copy_policy(config, &sent) == SentCopy::ServerFiled, raw: sent.raw_rfc2822 }),
            Err(e) => Err(SendFail {
                verdict: classify(Err(&e)),
                fail: scrub(&self.secrets, Fail::from(e.message)),
            }),
        }
    }

    fn file_sent(&mut self, sent: &SendOutcome, folder: Option<&str>) -> Result<(), Fail> {
        if sent.server_saved_sent {
            return Ok(());
        }
        let filed = self.step(async |session| {
            // The folder the user picked; one renamed or gone since (`[TRYCREATE]`) is no reason to
            // lose the copy: the server's Sent takes it.
            if let Some(folder) = folder.filter(|f| !f.is_empty()) {
                if imap::append_email(session, folder, &sent.raw, "\\Seen", None).await.is_ok() {
                    return Ok(());
                }
            }
            let sent_box = imap::ensure_sent_mailbox(session).await?;
            imap::append_email(session, &sent_box, &sent.raw, "\\Seen", None).await?;
            Ok(())
        });
        let Err(mut fail) = filed else { return Ok(()) };
        let Some(message_id) = mailvault_core::maildir::message_id_in(&sent.raw) else { return Err(fail) };
        // The connection was lost, maybe after the server stored the copy: look before filing again.
        for wait in imap::SENT_AGAIN_WAITS {
            if !matches!(&fail, Fail::Code(_, why) if imap::sent_copy_lost(why)) {
                break;
            }
            let again = block_on_until_stop(async {
                tokio::time::sleep(wait).await;
                let mailbox = match folder.filter(|f| !f.is_empty()) {
                    Some(folder) => folder.to_string(),
                    None => {
                        let mut session = imap::create_imap_session_no_compress(&self.config, &self.pool).await?;
                        imap::ensure_sent_mailbox(&mut session).await?
                    }
                };
                imap::file_sent_again(&self.config, &self.pool, &mailbox, &sent.raw, message_id.trim_matches(['<', '>'])).await
            });
            match again {
                None => return Err(Fail::cancelled()),
                Some(Ok(())) => return Ok(()),
                Some(Err(e)) => fail = scrub(&self.secrets, Fail::from(e)),
            }
        }
        Err(fail)
    }

    fn has_message_ids(&mut self) -> bool {
        // Filled at sign-in from the server's CAPABILITY.
        block_on(self.pool.has_capability(&self.config, "X-GM-EXT-1"))
    }

    fn message_ids(&mut self, folder: &FolderRow, uids: &[u32]) -> Result<Vec<(u32, String)>, Fail> {
        self.step(async |session| {
            let (got, rows) = abd_cmds::list_rows_in_generation(session, &folder.path, uids, true, false).await?;
            check_validity(got, folder)?;
            Ok(rows.into_iter().filter_map(|r| Some((r.uid, r.gm_msgid?.to_string()))).collect())
        })
    }

    fn wait_for_change(&mut self, folder: &FolderRow, watch: &Watch) -> Result<Change, Fail> {
        if self.session.is_none() {
            return Err(Fail::Code(Code::HostUnreachable, "the IMAP session ended".into()));
        }
        // Filled at sign-in from the server's CAPABILITY.
        if !block_on(self.pool.has_capability(&self.config, "IDLE")) {
            return self.poll_change(folder, watch);
        }
        let mut session = self.session.take().expect("checked above");
        let path = folder.path.clone();
        // On a failure the session is dropped (the connection closes); the caller drops this
        // backend and connects again.
        let out = block_on(async move {
            imap::select_mailbox(&mut session, &path).await?;
            let mut handle = session.idle();
            handle.init().await.map_err(|e| Fail::from(format!("IDLE failed: {e}")))?;
            let started = Instant::now();
            let change = loop {
                let left = watch.reissue.saturating_sub(started.elapsed());
                if watch.stopped() || left.is_zero() {
                    break Change::Quiet;
                }
                // Short slices on the one IDLE, so a stop is seen within a slice. Silence is the
                // normal state of an IDLE: core's stall deadline is off for the wait.
                let response = {
                    let (wait, _interrupt) = handle.wait_with_timeout(left.min(STOP_CHECK));
                    imap::expecting_silence(wait).await
                };
                match response {
                    Ok(IdleResponse::NewData(_)) => break Change::Changed,
                    Ok(IdleResponse::Timeout) => {}
                    // Our interrupt is held for the slice, so this is the stream ending: the
                    // server closed the connection. Treated as more waiting it would spin.
                    Ok(IdleResponse::ManualInterrupt) => {
                        return Err(Fail::Code(Code::HostUnreachable, "the server closed the IDLE connection".into()))
                    }
                    Err(e) => return Err(Fail::from(format!("IDLE ended: {e}"))),
                }
            };
            // Bounded: a stop must not hang on a connection that went away.
            let done_wait = if watch.stopped() { DONE_WAIT_STOPPING } else { DONE_WAIT };
            match async_std::future::timeout(done_wait, handle.done()).await {
                Ok(Ok(session)) => Ok((session, change)),
                Ok(Err(e)) => Err(Fail::from(format!("DONE failed: {e}"))),
                Err(_) => Err(Fail::Code(Code::Timeout, "DONE got no answer".into())),
            }
        });
        match out {
            Ok((session, change)) => {
                self.session = Some(session);
                Ok(change)
            }
            Err(f) => Err(scrub(&self.secrets, f)),
        }
    }
}
