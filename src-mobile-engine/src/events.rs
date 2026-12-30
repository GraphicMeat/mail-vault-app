//! What the engine pushes to the shell. The shell installs one sink with
//! [`Engine::set_event_sink`](crate::Engine::set_event_sink) and forwards each event to the page.
//! Payloads carry ids, paths and counts only: never a secret, never core's error text.

use serde_json::Value;

/// `{accountId, folder, added, removed, updated, listGen}`: a sync pass changed a folder's rows.
pub const FOLDER_CHANGED: &str = "mobile.folder.changed";
/// `{accountId}`: the account's folder list or a folder's counts changed.
pub const FOLDERS_CHANGED: &str = "mobile.folders.changed";
/// `{accountId, state: "idle"|"syncing"|"error", code?}`; `code` is an accounts error code.
pub const SYNC_STATE: &str = "mobile.sync.state";

/// `{seq, accountId, outcome: "done"|"dropped"|"retrying"|"discarded", reason?}`: one replay
/// attempt at a journaled action ended, or the user gave it up (`discarded`, no reason). `reason`
/// is `GONE`, `FOLDER_GONE` or `REFUSED` for `dropped`, an accounts error code for `retrying`.
pub const ACTION_RESULT: &str = "mobile.action.result";

/// `{jobId, received, total}`: an attachment download moved on. Both counts are transfer-encoded
/// octets (`total` is the part's size as the server reports it), so `received` can end a little
/// off `total`.
pub const ATTACHMENT_PROGRESS: &str = "mobile.attachment.progress";
/// `{jobId, path}`: the part is whole on disk at `path` (fsynced, under its final name).
pub const ATTACHMENT_DONE: &str = "mobile.attachment.done";
/// `{jobId, code}`: the download stopped. `code` is `GONE` (the message, the part or the account
/// is no longer there), `CANCELLED`, or an accounts error code (the `.part` stays for a resume).
pub const ATTACHMENT_FAILED: &str = "mobile.attachment.failed";

/// `{id, accountId, outcome: "sent"|"queued"|"failed"|"uncertain", reason?}`: one attempt at an
/// outbox row ended. `reason` is a code: an accounts error code for `queued` (it waits and tries
/// again), `REFUSED`, `RECIPIENT_REFUSED`, `AUTH_FAILED`, `ATTACHMENT_MISSING` or `INVALID` for `failed`, and for
/// `uncertain` (the connection broke after the server may have taken it) the accounts error code.
pub const SEND_RESULT: &str = "mobile.send.result";

/// `{accountId, folder, uid?}`: the user tapped a new-mail notification (`uid` absent for a
/// summary). The SHELL emits it, not the engine, in the same `mobile-event` envelope, when the
/// native side reports the tap (`src-tauri-mobile/src/background.rs`); listed here so the page's
/// `listen` is checked against one list.
pub const NOTIFICATION_OPEN: &str = "mobile.notification.open";

/// `{premium, source, expiresMs}`: the Premium status changed (a check, a purchase, a sign-in or
/// sign-out). The same shape as `mobile.premium.status`; never an id or a receipt.
pub const PREMIUM_CHANGED: &str = "mobile.premium.changed";

/// `{email, state: "found"|"expired"|"stopped"}`: the website sign-in's look for its code mail
/// (`signin_watch.rs`) found the code (held in the engine for one `webSignIn.verify {found}`),
/// ran out of its 10 minutes, or was stopped. Never the code.
pub const PREMIUM_SIGNIN_CODE: &str = "mobile.premium.signinCode";

/// `{id, accountId}`: a follow-up reminder's check found no reply (plan 4 Task 9); the reminder is
/// listed in "Follow up" (`mobile.followup.list`) until dismissed.
pub const FOLLOWUP_DUE: &str = "mobile.followup.due";

/// `{id, accountId}`: a snooze ended (its message is back, or was moved elsewhere meanwhile).
pub const SNOOZE_WOKEN: &str = "mobile.snooze.woken";

/// `{accountId, direction: "download"|"upload", percent}`: the account's transfer today reached
/// the warning share of its daily limit (Settings > Data usage, "Warn when nearing daily limit");
/// at most once per account and UTC day (`usage.rs`).
pub const USAGE_WARNING: &str = "mobile.usage.warning";

/// `{batchId, ruleId, processed, total, matched, done, assigned?, code?}`: an auto-tag backfill
/// moved on (`auto_tags.rs`); `done` with `assigned` (what it newly tagged) when it ended, `code`
/// when it stopped early (`AI_NOT_CONFIGURED`, `AI_FAILED`, `NEEDS_REMOTE`,
/// `E_GOOGLE_MAIL_ON_DEVICE_ONLY`, `INVALID`).
pub const AUTO_TAGS_PROGRESS: &str = "mobile.autoTags.progress";

/// `{tagId, items: [{accountId, folder, uid}]}`: the engine assigned a tag on its own (an
/// auto-tag rule), so the rows on screen show it.
pub const TAGS_ASSIGNED: &str = "mobile.tags.assigned";

/// `{family, state: "downloading"|"ready"|"failed", done?, total?, bytes?, errorCode?}`: a Google
/// font's download moved on (`fonts.rs`).
pub const FONTS_DOWNLOAD: &str = "mobile.fonts.download";

/// Every event name the engine emits: the one list `events.json` must match (a test checks it) and
/// the page's `listen('…')` names are checked against.
pub const EVENTS: &[&str] = &[
    ACTION_RESULT,
    ATTACHMENT_DONE,
    ATTACHMENT_FAILED,
    ATTACHMENT_PROGRESS,
    AUTO_TAGS_PROGRESS,
    FOLDER_CHANGED,
    FOLDERS_CHANGED,
    FOLLOWUP_DUE,
    FONTS_DOWNLOAD,
    NOTIFICATION_OPEN,
    PREMIUM_CHANGED,
    PREMIUM_SIGNIN_CODE,
    SEND_RESULT,
    SNOOZE_WOKEN,
    SYNC_STATE,
    TAGS_ASSIGNED,
    USAGE_WARNING,
];

pub(crate) type EventSink = Box<dyn Fn(&str, Value) + Send + Sync>;
