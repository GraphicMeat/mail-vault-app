//! The user's mobile settings (plan Ruling 14): rows of the `settings` table, read by background
//! runs that have no page, and by the page through `mobile.settings.get` / `mobile.settings.set`.
//!
//! - `notifications`: `"on"` | `"off"` (default `"off"`, plan Ruling 10: opt-in). Turning it on
//!   takes the background run's baseline there and then (`background::seed_baselines`): each
//!   INBOX the list has synced gets its watermark at its newest uid, timed now, so mail that came
//!   while it was off is no flood and mail that comes after the switch is news, even before the
//!   first run. An INBOX never synced gets no row: its first run takes the baseline.
//! - `notificationPreview`: `true` | `false` (default `true`): a notification shows sender and
//!   subject, or only "New message" and the account.
//! - `language`: one of the nine app languages (`LANGUAGES`), or unset (`null`): the page then
//!   follows the system language. Picked on the tour's first step, read before the first paint.
//! - `onboardingComplete`: `true` once the first-run tour was finished or skipped (default
//!   `false`). An install that already has accounts is marked done without seeing it.
//! - `backgroundDownload`: `true` | `false` (default `true`): a background run downloads new mail
//!   (headers of every synced folder, bodies of recent INBOX mail) so it is there offline when the
//!   app opens, notifications on or off (`background.rs`). Off, a run dials only for what
//!   notifications, scheduled sends and follow-up reminders need.
//! - The preferences in [`PREFS`] (theme, palette, mark as read, delete, swipes, send delay, dates,
//!   remote images, and the ones only stored for now), through `mobile.prefs.get` /
//!   `mobile.prefs.set`: each with the default that is the phone's behaviour without it. Every
//!   desktop import that carries the desktop's settings sets them (`desktopSettingsAppliedAt`, the
//!   time an import last applied them).

use crate::db::{Engine, EngineError};
use crate::rpc::{parse, RpcError};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

pub(crate) const NOTIFICATIONS: &str = "notifications";
pub(crate) const NOTIFICATION_PREVIEW: &str = "notificationPreview";
pub(crate) const LANGUAGE: &str = "language";
pub(crate) const ONBOARDING_COMPLETE: &str = "onboardingComplete";
pub(crate) const BACKGROUND_DOWNLOAD: &str = "backgroundDownload";
/// When (epoch ms) a desktop import first applied the desktop's global settings.
pub(crate) const DESKTOP_SETTINGS_APPLIED_AT: &str = "desktopSettingsAppliedAt";

/// How a preference is stored (always as text in `settings`) and what the page may set.
#[derive(Clone, Copy)]
pub(crate) enum Kind {
    Bool,
    OneOf(&'static [&'static str]),
    /// One of [`APP_FONTS`], or `google:` or `nerd:` and a family of that catalogue.
    AppFont,
    Int(i64, i64),
    /// A string of at most this many characters.
    Text(usize),
    /// A JSON list of at most this many bytes.
    List(usize),
    SearchHistory,
    FilterUsageHistory,
    /// A JSON list of at most this many bytes, or null (desktop's "every one" for a pick).
    ListOrNull(usize),
    /// A JSON object of at most this many bytes (the page checks its shape).
    Object(usize),
    /// One of these numbers (desktop's `textScale`).
    Num(&'static [f64]),
    /// The Custom palette's colours (desktop's themeStore `customPalette`, src/utils/customPalette.js):
    /// `{ dark?, light? }`, each `{ seed?: { bg?, text?, accent? }, over?: { <desk token>?: hex } }`,
    /// every value `#` and 3 or 6 hex digits. Any other key or value is refused.
    CustomPalette,
}

/// The desk tokens a custom palette may set (src/utils/customPalette.js `DESK_TOKENS`). Custody
/// and status colours are not among them: they keep their meaning in every palette.
pub(crate) const DESK_TOKENS: &[&str] = &[
    "bg", "surface", "surface-hover", "border", "border-strong", "input-bg", "text", "text-muted",
    "accent", "accent-text", "accent-fill", "accent-hover", "accent-tint", "text-on-tint", "row-selected", "row-related",
];
const SEEDS: &[&str] = &["bg", "text", "accent"];
/// A custom palette holds at most 2 x 19 colours; this is far above that.
const CUSTOM_PALETTE_MAX_BYTES: usize = 4096;

fn is_hex_colour(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        let h = s.strip_prefix('#').unwrap_or("");
        (h.len() == 3 || h.len() == 6) && h.bytes().all(|b| b.is_ascii_hexdigit())
    })
}

/// Whether `v` is an object whose keys are all in `keys` and whose values all pass `ok`.
fn object_of(v: &Value, keys: &[&str], ok: impl Fn(&Value) -> bool) -> bool {
    v.as_object().is_some_and(|o| o.iter().all(|(k, v)| keys.contains(&k.as_str()) && ok(v)))
}

fn is_custom_palette(v: &Value) -> bool {
    let mode = |m: &Value| {
        m.as_object().is_some_and(|o| {
            o.iter().all(|(k, v)| match k.as_str() {
                "seed" => object_of(v, SEEDS, is_hex_colour),
                "over" => object_of(v, DESK_TOKENS, is_hex_colour),
                _ => false,
            })
        })
    };
    object_of(v, &["dark", "light"], mode)
}

/// The most JSON bytes of `folderIconColors` the phone stores (a desktop import cuts its picks to this).
pub(crate) const FOLDER_COLORS_MAX_BYTES: usize = 32 * 1024;
/// The most JSON bytes of `accountGroups` the phone stores (100 groups and their members fit).
pub(crate) const ACCOUNT_GROUPS_MAX_BYTES: usize = 32 * 1024;

/// What a swipe may do on the phone.
pub(crate) const SWIPES: &[&str] = &["toggleRead", "delete", "flag", "move", "none", "star", "archive", "snooze"];
/// Desktop's `TEXT_SCALES` (`src/utils/appFont.js`).
pub(crate) const TEXT_SCALES: &[f64] = &[0.9, 1.0, 1.1, 1.25, 1.5];
/// Desktop's bundled `APP_FONTS` ids (`src/utils/appFont.js`): every one ships with the app.
/// `google:<Family>` and `nerd:<Family>` are ones the user downloaded (`fonts.rs`).
pub(crate) const APP_FONTS: &[&str] =
    &["system", "instrument-sans", "inter", "atkinson", "ibm-plex-sans", "source-sans", "jetbrains-mono", "fira-code", "ibm-plex-mono"];

/// The phone's preferences: key, kind, and the default (as JSON) that is the phone's behaviour
/// without the setting. Shown and applied: theme .. emailViewerTheme, the conversation list
/// (threadMode, threadSortOrder: the page asks for `threads`, `threads.rs`), link safety,
/// `attachmentReminder` (compose asks before such a send) and `templates` (`[{name, body}]`,
/// compose inserts them), `quickActionsReader` (the viewer's bar). Stored for later waves: the rest.
pub(crate) const PREFS: &[(&str, Kind, &str)] = &[
    ("theme", Kind::OneOf(&["system", "light", "dark"]), "\"system\""),
    ("palette", Kind::OneOf(&["indigo", "graphite", "teal", "mono", "slate", "stone", "sage", "clay", "blue", "custom"]), "\"blue\""),
    // The Custom palette's own colours; `{}` draws the page's default custom colours.
    ("customPalette", Kind::CustomPalette, "{}"),
    // Opening a message marks it read, as before.
    ("markAsReadMode", Kind::OneOf(&["auto", "delay", "manual"]), "\"auto\""),
    ("markAsReadDelay", Kind::Int(0, 60), "3"),
    // Delete has its undo toast; no question first.
    ("confirmBeforeDelete", Kind::Bool, "false"),
    // What the plain Delete does. Deleting everywhere has no undo, so it asks until told not to.
    ("deleteAction", Kind::OneOf(&["trash", "everywhere"]), "\"trash\""),
    ("confirmDeleteEverywhere", Kind::Bool, "true"),
    // After a delete the viewer opens the message below.
    ("afterDeleteSelect", Kind::OneOf(&["next", "previous", "nextUnread", "previousUnread", "none"]), "\"next\""),
    // Swiping left shows the trailing action (delete), swiping right the leading one (read).
    ("swipeLeftAction", Kind::OneOf(SWIPES), "\"delete\""),
    ("swipeRightAction", Kind::OneOf(SWIPES), "\"toggleRead\""),
    ("previewTextRecognition", Kind::Bool, "false"),
    ("mailChime", Kind::OneOf(&["Glass", "Ping", "Pop", "Purr", "Tink", "none"]), "\"Glass\""),
    // Seconds a sent message waits with Undo; 0 sends at once. Within the free schedule limit.
    ("sendDelay", Kind::Int(0, 300), "0"),
    // Remote images wait for "Load images".
    ("holdExternalContent", Kind::Bool, "true"),
    // Premium strips tracking pixels while it is on (body.rs).
    ("trackerBlockingEnabled", Kind::Bool, "true"),
    ("dateFormat", Kind::OneOf(&["auto", "MM/dd/yyyy", "dd/MM/yyyy", "yyyy-MM-dd", "dd MMM yyyy", "custom"]), "\"auto\""),
    ("customDateFormat", Kind::Text(64), "\"\""),
    ("timeFormat", Kind::OneOf(&["auto", "12h", "24h"]), "\"auto\""),
    // The message's own theme (Settings > Appearance); "system" follows the app's.
    ("emailViewerTheme", Kind::OneOf(&["system", "light", "dark"]), "\"system\""),
    // The list groups conversations unless flat (the page passes `threads`; `threads.rs`).
    ("threadMode", Kind::OneOf(&["grouped", "expandable", "flat"]), "\"expandable\""),
    ("threadSortOrder", Kind::OneOf(&["oldest-first", "newest-first"]), "\"oldest-first\""),
    // Mail view: the list, or chat (the folder by person, `chat.rs`; ChatView.jsx).
    ("viewStyle", Kind::OneOf(&["list", "chat"]), "\"list\""),
    // The home screen icon (the shell sets the OS alternate icon: `mobile_app_icon`).
    ("appIcon", Kind::OneOf(&["purple", "teal", "red", "blue", "green", "sand", "clay", "sage", "stone"]), "\"blue\""),
    ("autoSaveDrafts", Kind::Bool, "true"),
    ("attachmentReminder", Kind::Bool, "true"),
    // The body reply carries core's link scan (body.rs); the viewer marks flagged links and, with
    // click confirmation, asks before opening one.
    ("linkSafetyEnabled", Kind::Bool, "true"),
    ("linkSafetyClickConfirm", Kind::Bool, "true"),
    // Account pictures from Gravatar (`gravatar.rs`, desktop's `gravatarEnabled`): off, no lookup.
    ("gravatarEnabled", Kind::Bool, "true"),
    // Settings > Search index (search.rs, search_attach.rs): body words in the index, and the
    // text of downloaded attachments (Premium).
    ("searchIndexBodies", Kind::Bool, "true"),
    ("searchIndexAttachments", Kind::Bool, "true"),
    ("searchIndexImageText", Kind::Bool, "true"),
    ("searchMailboxConcurrency", Kind::Int(1, 5), "3"),
    ("searchHistoryLimit", Kind::Int(20, 500), "20"),
    ("filterHistoryPeriodDays", Kind::Int(30, 365), "30"),
    ("topFiltersLimit", Kind::Int(1, 50), "20"),
    ("emailListGrouping", Kind::OneOf(&["chronological", "sender"]), "\"chronological\""),
    ("fetchMode", Kind::OneOf(&["keepRecent", "hoarder", "onDemand", "indexOnly"]), "\"keepRecent\""),
    ("importantSenders", Kind::List(64 * 1024), "[]"),
    ("templates", Kind::List(512 * 1024), "[]"),
    // Hide view mail (desktop's names, so a desktop import carries them): on, and the views picked;
    // null (desktop's default) is every view.
    ("hideViewMail", Kind::Bool, "false"),
    ("hideViewMailViews", Kind::ListOrNull(16 * 1024), "null"),
    // MailVault's notes about Premium pinned in the inbox (lifecycle.rs), desktop's switch.
    ("lifecycleMessages", Kind::Bool, "true"),
    // The shared sidebar's account picker, folder presentation and saved view folders.
    ("sidebarAccounts", Kind::OneOf(&["list", "switcher"]), "\"list\""),
    ("sidebarStyle", Kind::OneOf(&["list", "tagcloud"]), "\"list\""),
    ("viewFolderMode", Kind::OneOf(&["fold", "inbox", "all"]), "\"fold\""),
    ("sidebarFolders", Kind::OneOf(&["shared", "separate", "nested", "pinned", "smart", "tabs", "tree"]), "\"shared\""),
    ("sidebarHidden", Kind::Object(4 * 1024), "{}"),
    // Customize Sidebar (desktop's names): the shortcuts above or below the folders, the bottom bar
    // (Focus, the privacy switch), and the accounts' order (the phone's account ids).
    ("sidebarShortcutsAt", Kind::OneOf(&["top", "bottom"]), "\"top\""),
    ("sidebarProgressAt", Kind::OneOf(&["bottom", "top"]), "\"bottom\""),
    ("sidebarFooter", Kind::Bool, "true"),
    ("accountOrder", Kind::List(16 * 1024), "[]"),
    // Desktop's Explorer (explorer.rs, Explorer.jsx): the list or the Explorer, and how it groups.
    ("emailListView", Kind::OneOf(&["list", "explorer"]), "\"list\""),
    ("explorerGrouping", Kind::OneOf(&["date", "sender", "conversation"]), "\"date\""),
    ("explorerDateDepth", Kind::OneOf(&["month", "day"]), "\"month\""),
    // Appearance: the page's text size and font (applyLook), list rows (MessageRow.jsx), the
    // signature fold (mailFrame.js) and the viewer toolbar's labels (Viewer.jsx).
    ("textScale", Kind::Num(TEXT_SCALES), "1"),
    ("appFont", Kind::AppFont, "\"instrument-sans\""),
    ("listDensity", Kind::OneOf(&["comfortable", "compact"]), "\"comfortable\""),
    // The phone's rows always had one line of the message's text.
    ("listPreviewLines", Kind::Int(0, 3), "2"),
    // Desktop's account marks on an All Inboxes row (src/utils/accountRowMarks.js):
    // `{ tint, bar, sidebar }`, a mark not `true` is off. A store from before the setting reads
    // `{}` (its rows stay unmarked); a new store is seeded tinted (`seed_settings_advanced`).
    (ACCOUNT_ROW_MARKS, Kind::Object(256), "{}"),
    // Folder glyph colours (desktop's `folderIconStyle` and `folderIconColors`, src/utils/folderIconColor.js):
    // one colour per kind of folder, or the theme's accent; picks are `{ "<account id>|<path>": "#rrggbb" }`.
    ("folderIconStyle", Kind::OneOf(&["colorful", "theme"]), "\"colorful\""),
    ("folderIconColors", Kind::Object(FOLDER_COLORS_MAX_BYTES), "{}"),
    // Desktop's layout choices the phone draws: message rows two lines or one (MessageRow.jsx),
    // the drawer's row spacing, a view's drawer badge (unread, total or both) and an account
    // group's row (tinted glyph, colour bubble, fold arrow last).
    ("emailListStyle", Kind::OneOf(&["compact", "default"]), "\"compact\""),
    // A split screen's reading pane (the open Duo, an iPad): beside the list or below it.
    ("layoutMode", Kind::OneOf(&["three-column", "two-column"]), "\"three-column\""),
    ("sidebarDensity", Kind::OneOf(&["comfortable", "compact"]), "\"comfortable\""),
    ("viewCountMode", Kind::OneOf(&["unread", "total", "both"]), "\"unread\""),
    ("sidebarGroupStyle", Kind::OneOf(&["tinted", "bubble", "trailing"]), "\"tinted\""),
    // The phone showed every signature.
    ("signatureDisplay", Kind::OneOf(&["smart", "always-show", "always-hide", "collapsed"]), "\"always-show\""),
    // The phone's toolbar had icons only.
    ("actionButtonDisplay", Kind::OneOf(&["icon-only", "icon-label", "text-only"]), "\"icon-only\""),
    // Mail: list rows swipe (MessageRow.jsx), the launch and foreground sync (store.js, App.jsx),
    // attachments fetched as a message opens (AttachmentChip.jsx), and the row after a delete in
    // All Inboxes (prefs.js `afterDeletePick`).
    ("trackpadSwipeEnabled", Kind::Bool, "true"),
    ("refreshOnLaunch", Kind::Bool, "true"),
    // Desktop's automatic refresh, in minutes (0: never): the page syncs the open folder this often
    // while the app is in front (App.jsx). Background runs keep the system's own schedule.
    ("refreshInterval", Kind::Int(0, 1440), "0"),
    ("autoDownloadAttachments", Kind::Bool, "false"),
    ("afterDeleteSameAccount", Kind::Bool, "false"),
    // Notifications: the system's sound on a new-mail notification, and the app icon's badge
    // (background.rs `badge_count`; posted by the shell's background run).
    ("notificationSound", Kind::Bool, "true"),
    // On by default, as desktop's dock badge.
    ("badgeEnabled", Kind::Bool, "true"),
    ("badgeMode", Kind::OneOf(&["unread", "total"]), "\"unread\""),
    // The viewer's bar, in order (Settings > Appearance > Quick actions; the page keeps the
    // phone's actions only, at most four). The rest are under More.
    ("quickActionsReader", Kind::List(1024), "[\"toggleRead\",\"flag\",\"move\",\"delete\"]"),
    // The list row's wheel and the selection bar (Settings > Appearance > Quick actions): desktop's
    // `quickActions` (`{ defaults: { row, selection, reader }, overrides, styleLinks }`, normalized
    // by the page with src/utils/quickActions.js). `{}` is desktop's defaults, with the wheel for
    // the row. The viewer's own bar stays `quickActionsReader`.
    ("quickActions", Kind::Object(64 * 1024), "{}"),
    // Desktop's account groups (a desktop import writes them; transfer.rs `apply_groups`):
    // `{ list: [{ name, color?, icon?, collapsed? }], members: { <account id>: <group name> } }`,
    // the list in the desktop's sidebar order, names matched whatever their case.
    ("accountGroups", Kind::Object(ACCOUNT_GROUPS_MAX_BYTES), "{}"),
    // Settings > Logs: Standard masks addresses in the log file, Verbose keeps them (`logs.rs`).
    ("logVerbosity", Kind::OneOf(&["standard", "verbose"]), "\"standard\""),
    // Settings > AI (`ai.rs`): desktop's `aiSettings` with the phone's one provider, an
    // OpenAI-compatible endpoint. Off: no AI call is made, and quick replies stay deterministic.
    ("aiEnabled", Kind::Bool, "false"),
    ("aiEndpointUrl", Kind::Text(512), "\"\""),
    ("aiEndpointModel", Kind::Text(200), "\"\""),
    // An explicit AI action runs without its review once this endpoint was reviewed.
    ("aiSkipPreview", Kind::Bool, "false"),
    // Settings > Storage > Deleted emails: how many days the bin keeps a deleted message
    // (`bin.rs`), desktop's choices and default.
    ("deletedRetentionDays", Kind::Int(1, 30), "1"),
    // Settings shows its Advanced tier (every page) rather than Regular. Off for a new store; a
    // store from before the setting is written on (`seed_settings_advanced`).
    (SETTINGS_ADVANCED, Kind::Bool, "false"),
];

/// Settings' Advanced tier (desktop's `settingsAdvanced`).
pub(crate) const SETTINGS_ADVANCED: &str = "settingsAdvanced";

/// Account marks (desktop's `accountRowMarks`).
pub(crate) const ACCOUNT_ROW_MARKS: &str = "accountRowMarks";

/// Writes `settingsAdvanced` once, when the store has none: off in a new store (`fresh`), on in
/// one from before the setting or one rebuilt over a corrupt file, so an update keeps the full
/// settings it had. Run on every open (db.rs `try_open`). A new store also starts with its All
/// Inboxes rows tinted in their account's colour; any other keeps them as they were (the `{}`
/// default, unmarked), so nothing is written for it.
pub(crate) fn seed_settings_advanced(c: &Connection, fresh: bool) -> rusqlite::Result<()> {
    c.execute(
        "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
        (SETTINGS_ADVANCED, if fresh { "false" } else { "true" }),
    )?;
    if fresh {
        c.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            (ACCOUNT_ROW_MARKS, r#"{"tint":true,"bar":false,"sidebar":false}"#),
        )?;
    }
    Ok(())
}

/// The shared settings store's choices with no row of their own.
pub(crate) const SHARED_SETTINGS: &str = "sharedSettings";

// transfer::apply_global uses pref(), so never include private history in
// that lookup, even for an otherwise valid desktop settings payload.
const LOCAL_ONLY: &[(&str, Kind, &str)] = &[
    ("searchHistory", Kind::SearchHistory, "[]"),
    ("filterUsageHistory", Kind::FilterUsageHistory, "[]"),
    // The shared settings page's choices with no row of their own (src/preview/storage.js
    // SHARED_SETTINGS), those not at their default. The engine keeps them and reads only the Focus
    // session among them (focus.rs).
    (SHARED_SETTINGS, Kind::Object(4 * 1024 * 1024), "{}"),
];

fn local_pref(key: &str) -> Option<(Kind, &'static str)> {
    pref(key).or_else(|| LOCAL_ONLY.iter().find(|p| p.0 == key).map(|p| (p.1, p.2)))
}

pub(crate) fn pref(key: &str) -> Option<(Kind, &'static str)> {
    PREFS.iter().find(|p| p.0 == key).map(|p| (p.1, p.2))
}

const HISTORY_BYTES: usize = 512 * 1024;

fn history_text(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !s.trim().is_empty() && s.len() <= 4096 && !s.contains(['\n', '\r', '\0']))
}

fn filter_entry(value: &Value) -> bool {
    value.as_object().is_some_and(|obj| obj.len() == 3)
        && matches!(value["type"].as_str(), Some("sender" | "folder" | "dateRange" | "hasAttachments"))
        && history_text(&value["value"])
        && value["timestamp"].as_u64().is_some_and(|n| n <= 9_007_199_254_740_991)
}

/// `value` as stored for a preference of `kind`, or `None` when it is not one it takes.
pub(crate) fn encode(kind: Kind, value: &Value) -> Option<String> {
    match kind {
        Kind::Bool => value.as_bool().map(|b| b.to_string()),
        Kind::OneOf(allowed) => value.as_str().filter(|s| allowed.contains(s)).map(str::to_string),
        Kind::AppFont => value
            .as_str()
            .filter(|s| APP_FONTS.contains(s) || mailvault_core::google_fonts::of_font_id(s).is_some())
            .map(str::to_string),
        Kind::Int(lo, hi) => value.as_i64().filter(|n| (lo..=hi).contains(n)).map(|n| n.to_string()),
        Kind::Text(max) => value.as_str().filter(|s| s.chars().count() <= max && !s.contains(['\n', '\r'])).map(str::to_string),
        Kind::SearchHistory | Kind::FilterUsageHistory => {
            let entries = value.as_array()?;
            let valid = if matches!(kind, Kind::SearchHistory) {
                entries.len() <= 500 && entries.iter().all(history_text)
            } else {
                entries.len() <= 1000 && entries.iter().all(filter_entry)
            };
            valid.then(|| value.to_string()).filter(|s| s.len() <= HISTORY_BYTES)
        }
        Kind::List(max) => value.is_array().then(|| value.to_string()).filter(|s| s.len() <= max),
        Kind::ListOrNull(max) => (value.is_array() || value.is_null()).then(|| value.to_string()).filter(|s| s.len() <= max),
        Kind::Object(max) => value.is_object().then(|| value.to_string()).filter(|s| s.len() <= max),
        Kind::Num(allowed) => value.as_f64().filter(|n| allowed.contains(n)).map(|n| json!(n).to_string()),
        Kind::CustomPalette => is_custom_palette(value).then(|| value.to_string()).filter(|s| s.len() <= CUSTOM_PALETTE_MAX_BYTES),
    }
}

/// A stored preference as JSON; a missing or unreadable one is its default.
pub(crate) fn decode(kind: Kind, stored: Option<String>, default: &str) -> Value {
    let fallback = || serde_json::from_str(default).unwrap_or(Value::Null);
    let Some(s) = stored else { return fallback() };
    let v = match kind {
        Kind::Bool => match s.as_str() {
            "true" => Some(json!(true)),
            "false" => Some(json!(false)),
            _ => None,
        },
        Kind::OneOf(_) | Kind::AppFont | Kind::Text(_) => Some(json!(s)),
        Kind::Int(..) => s.parse::<i64>().ok().map(|n| json!(n)),
        Kind::SearchHistory | Kind::FilterUsageHistory if s.len() > HISTORY_BYTES => None,
        Kind::SearchHistory | Kind::FilterUsageHistory | Kind::List(_) | Kind::ListOrNull(_) | Kind::Object(_) | Kind::CustomPalette => serde_json::from_str::<Value>(&s).ok(),
        Kind::Num(_) => s.parse::<f64>().ok().map(|n| json!(n)),
    };
    v.filter(|v| encode(kind, v).is_some()).unwrap_or_else(fallback)
}

/// The app languages (the catalogs in `src/i18n/locales`). Nothing else is ever stored.
pub(crate) const LANGUAGES: [&str; 9] = ["en", "es", "fr", "it", "de", "pt-BR", "ja", "ko", "zh-Hans"];

// Internal keys (`premium.rs`), not user settings: never a secret, never set from outside.
/// The cached Premium answer: `{entitled, source, expiresMs, checkedMs}`.
pub(crate) const PREMIUM_STATE: &str = "premium.state";
/// The latest wall-clock time the engine has seen (epoch ms), for the clock guard.
pub(crate) const PREMIUM_CLOCK_HIGH: &str = "premium.clockHigh";
/// Set while this install's web registration (`register=1`) has not had its answer.
pub(crate) const PREMIUM_WEB_REGISTER: &str = "premium.webRegister";
/// The lifecycle notes delivered on this phone (core `lifecycle_mail::Store` as JSON; lifecycle.rs).
pub(crate) const PREMIUM_LIFECYCLE: &str = "premium.lifecycle";

/// A key the engine keeps for itself (`premium.*`, and `ai.*`: the endpoint the user reviewed a
/// send to, the dismissed quick replies): [`Engine::set_setting`] refuses it.
pub(crate) fn is_internal(key: &str) -> bool {
    key.starts_with("premium.") || key.starts_with("ai.") || key.starts_with("focus.")
}

pub(crate) fn get_in(c: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    c.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get::<_, Option<String>>(0))
        .optional()
        .map(Option::flatten)
}

/// Block tracking pixels (`trackerBlockingEnabled`, on unless turned off): Premium strips them only
/// while it is on.
pub(crate) fn tracker_blocking_on(c: &Connection) -> rusqlite::Result<bool> {
    Ok(get_in(c, "trackerBlockingEnabled")?.as_deref() != Some("false"))
}

/// Link safety scanning (`linkSafetyEnabled`, on unless turned off): the body reply carries core's
/// link scan (`body.rs`).
pub(crate) fn link_safety_on(c: &Connection) -> rusqlite::Result<bool> {
    Ok(get_in(c, "linkSafetyEnabled")?.as_deref() != Some("false"))
}

pub(crate) fn put_in(c: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value),
    )?;
    Ok(())
}

fn on(value: Option<String>) -> bool {
    value.as_deref() == Some("on")
}

fn preview(value: Option<String>) -> bool {
    value.as_deref() != Some("false")
}

impl Engine {
    /// `notifications` is `"on"`. A read failure counts as off: a background run then does nothing.
    pub fn notifications_on(&self) -> bool {
        on(self.setting(NOTIFICATIONS).ok().flatten())
    }

    /// Notifications show sender and subject (`notificationPreview`, on unless set to `false`), and
    /// never while privacy mode masks them in the app.
    pub fn notification_preview(&self) -> bool {
        preview(self.setting(NOTIFICATION_PREVIEW).ok().flatten()) && !self.privacy_mode()
    }

    /// Privacy mode is on: the page's own store (`mailvault-privacy`), kept in [`SHARED_SETTINGS`].
    fn privacy_mode(&self) -> bool {
        let shared = self.setting(SHARED_SETTINGS).ok().flatten().and_then(|s| serde_json::from_str::<Value>(&s).ok());
        shared.is_some_and(|s| s["mailvault-privacy"]["state"]["enabled"] == true)
    }

    /// Background runs download new mail (`backgroundDownload`, on unless set to `false`). A read
    /// failure counts as off, like [`Engine::notifications_on`].
    pub fn background_download_on(&self) -> bool {
        match self.setting(BACKGROUND_DOWNLOAD) {
            Ok(v) => preview(v),
            Err(_) => false,
        }
    }

    /// A new-mail notification plays the system's sound (`notificationSound`, on unless set to
    /// `false`; off too with the page's own chime off, which pages before 2026-12-30 wrote alone).
    pub fn notification_sound(&self) -> bool {
        preview(self.setting("notificationSound").ok().flatten()) && self.setting("mailChime").ok().flatten().as_deref() != Some("none")
    }

    /// The app icon's badge (`badgeEnabled`, `badgeMode`): the unread messages, or every message,
    /// in the inboxes of the accounts not hidden, as the phone has them (its own reads and deletes
    /// count at once). `None` while the badge is off: the shell then clears it.
    pub fn badge_count(&self) -> Result<Option<u64>, EngineError> {
        self.read(|c| {
            if get_in(c, "badgeEnabled")?.as_deref() == Some("false") {
                return Ok(None);
            }
            let unread_only = get_in(c, "badgeMode")?.as_deref() != Some("total");
            let hidden = crate::account_settings::HIDDEN_SQL.replace("{account}", "m.account_id");
            let sql = format!(
                "SELECT COUNT(*) FROM messages m WHERE m.folder = 'INBOX' COLLATE NOCASE AND COALESCE(m.local_deleted, 0) = 0 \
                 AND m.out_of_window_ms IS NULL AND (?1 = 0 OR COALESCE(m.local_seen, m.seen) = 0) AND NOT {hidden} \
                 AND EXISTS (SELECT 1 FROM accounts a WHERE a.id = m.account_id)"
            );
            let n: i64 = c.query_row(&sql, [unread_only as i64], |r| r.get(0))?;
            Ok(Some(n.max(0) as u64))
        })
    }

    fn settings_json(&self) -> Result<Value, EngineError> {
        let (n, p, l, o, d) = self.read(|c| {
            Ok((
                get_in(c, NOTIFICATIONS)?,
                get_in(c, NOTIFICATION_PREVIEW)?,
                get_in(c, LANGUAGE)?,
                get_in(c, ONBOARDING_COMPLETE)?,
                get_in(c, BACKGROUND_DOWNLOAD)?,
            ))
        })?;
        // A stored value that is not one of the nine reads as unset.
        let language = l.filter(|code| LANGUAGES.contains(&code.as_str()));
        Ok(json!({
            "notifications": if on(n) { "on" } else { "off" },
            "notificationPreview": preview(p),
            "language": language,
            "onboardingComplete": o.as_deref() == Some("true"),
            "backgroundDownload": preview(d),
        }))
    }

    fn prefs_json(&self) -> Result<Value, EngineError> {
        let all = PREFS.iter().chain(LOCAL_ONLY);
        let stored = self.read(|c| {
            let mut out = Vec::with_capacity(PREFS.len() + LOCAL_ONLY.len());
            for (key, _, _) in all.clone() {
                out.push(get_in(c, key)?);
            }
            Ok(out)
        })?;
        let mut out = serde_json::Map::new();
        for ((key, kind, default), v) in all.zip(stored) {
            out.insert((*key).to_string(), decode(*kind, v, default));
        }
        Ok(Value::Object(out))
    }
}

/// `mobile.settings.get {}` -> `{notifications: "on"|"off", notificationPreview: bool,
/// language: code|null, onboardingComplete: bool, backgroundDownload: bool}`.
pub(crate) fn get(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    engine.settings_json().map_err(|e| RpcError::Internal(e.to_string()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetParams {
    #[serde(default)]
    notifications: Option<String>,
    #[serde(default)]
    notification_preview: Option<bool>,
    #[serde(default)]
    language: Option<String>,
    #[serde(default)]
    onboarding_complete: Option<bool>,
    #[serde(default)]
    background_download: Option<bool>,
}

/// `mobile.settings.set {notifications?, notificationPreview?, language?, onboardingComplete?,
/// backgroundDownload?}` ->
/// the settings after the write.
/// Anything but the listed values is `INVALID` and changes nothing.
pub(crate) fn set(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: SetParams = parse(params)?;
    apply(engine, &p)?;
    get(engine, Value::Null)
}

/// `mobile.prefs.get {}` -> every preference of [`PREFS`] under its key, a missing one at its
/// default, plus `desktopSettingsAppliedAt` (epoch ms, or `null` before any import applied the
/// desktop's settings).
pub(crate) fn prefs_get(engine: &Engine, _params: Value) -> Result<Value, RpcError> {
    let mut out = engine.prefs_json().map_err(|e| RpcError::Internal(e.to_string()))?;
    let at = engine.setting(DESKTOP_SETTINGS_APPLIED_AT).map_err(|e| RpcError::Internal(e.to_string()))?;
    out["desktopSettingsAppliedAt"] = json!(at.and_then(|v| v.parse::<i64>().ok()));
    Ok(out)
}

/// `mobile.prefs.check {<preference>: value, ...}` -> `{refused: [key]}`: the values `prefs.set` does
/// not take (settings scanned from a computer may hold a choice the phone does not have). Writes nothing.
pub(crate) fn prefs_check(_engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let obj = params.as_object().ok_or_else(|| RpcError::Invalid("params must be an object".into()))?;
    let refused: Vec<&String> = obj.iter().filter(|(k, v)| local_pref(k).and_then(|(kind, _)| encode(kind, v)).is_none()).map(|(k, _)| k).collect();
    Ok(json!({ "refused": refused }))
}

/// `mobile.prefs.set {<preference>: value, ...}` -> the preferences after the write. A key not in
/// [`PREFS`], or a value it does not take, is `INVALID` and changes nothing.
pub(crate) fn prefs_set(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let params = if params.is_null() { json!({}) } else { params };
    let obj = params.as_object().ok_or_else(|| RpcError::Invalid("params must be an object".into()))?;
    if obj.get("fetchMode").and_then(Value::as_str) == Some("hoarder") && !crate::premium::active(engine.shared()) {
        return Err(RpcError::Premium("PREMIUM_REQUIRED"));
    }
    let mut writes = Vec::with_capacity(obj.len());
    for (key, value) in obj {
        let (kind, _) = local_pref(key).ok_or_else(|| RpcError::Invalid(format!("{key} is not a preference")))?;
        let stored = encode(kind, value).ok_or_else(|| RpcError::Invalid(format!("{key} has a value it does not take")))?;
        writes.push((key.as_str(), stored));
    }
    let mode_before = engine.read(crate::offline::mode).map_err(|e| RpcError::Internal(e.to_string()))?;
    engine
        .write(|c| {
            for (key, value) in &writes {
                put_in(c, key, value)?;
            }
            Ok(())
        })
        .map_err(|e| RpcError::Internal(e.to_string()))?;
    if let Some((_, v)) = writes.iter().find(|(k, _)| *k == crate::logs::VERBOSITY) {
        engine.shared().logs.set_verbose(crate::logs::is_verbose(Some(v.as_str())));
    }
    // A page that saves every preference sends the mode it already has: no clean-up then.
    if obj.contains_key("fetchMode") && engine.read(crate::offline::mode).map_err(|e| RpcError::Internal(e.to_string()))? != mode_before {
        crate::offline::policy_changed(engine).map_err(|e| RpcError::Internal(e.to_string()))?;
    }
    if writes.iter().any(|(key, _)| key.starts_with("searchIndex") || *key == "fetchMode") {
        // The index worker compares the settings it holds against these, after its current unit.
        crate::search::wake(engine.shared());
    }
    prefs_get(engine, Value::Null)
}

fn apply(engine: &Engine, p: &SetParams) -> Result<(), RpcError> {
    if let Some(n) = &p.notifications {
        if n != "on" && n != "off" {
            return Err(RpcError::Invalid("notifications is \"on\" or \"off\"".into()));
        }
    }
    if let Some(l) = &p.language {
        if !LANGUAGES.contains(&l.as_str()) {
            return Err(RpcError::Invalid("language is one of the app languages".into()));
        }
    }
    engine
        .write(|c| {
            if let Some(n) = &p.notifications {
                let was_on = on(get_in(c, NOTIFICATIONS)?);
                put_in(c, NOTIFICATIONS, n)?;
                if n == "on" && !was_on {
                    crate::background::seed_baselines(c)?;
                }
            }
            if let Some(v) = p.notification_preview {
                put_in(c, NOTIFICATION_PREVIEW, if v { "true" } else { "false" })?;
            }
            if let Some(l) = &p.language {
                put_in(c, LANGUAGE, l)?;
            }
            if let Some(v) = p.onboarding_complete {
                put_in(c, ONBOARDING_COMPLETE, if v { "true" } else { "false" })?;
            }
            if let Some(v) = p.background_download {
                put_in(c, BACKGROUND_DOWNLOAD, if v { "true" } else { "false" })?;
            }
            Ok(())
        })
        .map_err(|e| RpcError::Internal(e.to_string()))
}

/// [`Engine::set_setting`] of a user setting: the same checks and side effects as
/// `mobile.settings.set`. `None` for any other key (stored as given).
pub(crate) fn set_user_key(engine: &Engine, key: &str, value: &str) -> Option<Result<(), EngineError>> {
    let none = SetParams { notifications: None, notification_preview: None, language: None, onboarding_complete: None, background_download: None };
    let flag = |v: &str| match v {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    };
    let p = match key {
        NOTIFICATIONS => SetParams { notifications: Some(value.to_string()), ..none },
        NOTIFICATION_PREVIEW => match flag(value) {
            Some(v) => SetParams { notification_preview: Some(v), ..none },
            None => return Some(Err(EngineError::Db(format!("{NOTIFICATION_PREVIEW} is true or false")))),
        },
        LANGUAGE => SetParams { language: Some(value.to_string()), ..none },
        BACKGROUND_DOWNLOAD => match flag(value) {
            Some(v) => SetParams { background_download: Some(v), ..none },
            None => return Some(Err(EngineError::Db(format!("{BACKGROUND_DOWNLOAD} is true or false")))),
        },
        ONBOARDING_COMPLETE => match flag(value) {
            Some(v) => SetParams { onboarding_complete: Some(v), ..none },
            None => return Some(Err(EngineError::Db(format!("{ONBOARDING_COMPLETE} is true or false")))),
        },
        _ => {
            let (kind, _) = local_pref(key)?;
            // Stored as text: a flag or number arrives as its text, read here as JSON first.
            let v = serde_json::from_str::<Value>(value).ok().filter(|v| encode(kind, v).is_some()).unwrap_or_else(|| json!(value));
            // Through prefs_set: its Premium check and side effects (fetchMode, search index).
            return Some(prefs_set(engine, json!({ key: v })).map(|_| ()).map_err(|e| EngineError::Db(e.to_string())));
        }
    };
    Some(apply(engine, &p).map_err(|e| EngineError::Db(e.to_string())))
}

#[cfg(test)]
mod history_tests {
    use super::*;
    use std::sync::Arc;

    fn open(tmp: &tempfile::TempDir) -> Engine {
        Engine::open(tmp.path(), &tmp.path().join("cache"), Arc::new(crate::MemorySecrets::default())).unwrap()
    }

    #[test]
    fn phone_history_survives_reopen_and_deletion_but_is_never_importable() {
        let tmp = tempfile::tempdir().unwrap();
        let values = json!({
            "searchHistoryLimit": 30, "topFiltersLimit": 10, "filterHistoryPeriodDays": 90, "emailListGrouping": "sender",
            "searchHistory": ["tag:Travel", "from:ana@example.test"],
            "filterUsageHistory": [{"type":"sender", "value":"ana@example.test", "timestamp":1_782_000_000_000i64}]
        });
        let saved = open(&tmp).rpc("mobile.prefs.set", values.clone()).unwrap();
        assert_eq!(open(&tmp).rpc("mobile.prefs.get", json!({})).unwrap(), saved);
        for (key, value) in values.as_object().unwrap() {
            assert_eq!(saved[key], *value);
        }
        // The transfer mapping cannot address either private list.
        for key in ["searchHistory", "filterUsageHistory"] {
            assert!(pref(key).is_none());
        }
        assert!(pref("searchHistoryLimit").is_some());
        open(&tmp).rpc("mobile.prefs.set", json!({"searchHistory":["tag:Travel"], "filterUsageHistory":[]})).unwrap();
        let after = open(&tmp).rpc("mobile.prefs.get", json!({})).unwrap();
        assert_eq!(after["searchHistory"], json!(["tag:Travel"]));
        assert_eq!(after["filterUsageHistory"], json!([]));
        open(&tmp).rpc("mobile.prefs.set", json!({"searchHistory":[]})).unwrap();
        assert_eq!(open(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["searchHistory"], json!([]));
    }

    #[test]
    fn the_pages_shared_settings_survive_reopen_and_are_never_importable() {
        let tmp = tempfile::tempdir().unwrap();
        let shared = json!({"autoSaveInterval": 60, "pinnedFolders": {"a1": ["Work"]}});
        assert_eq!(open(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["sharedSettings"], json!({}));
        open(&tmp).rpc("mobile.prefs.set", json!({"sharedSettings": shared})).unwrap();
        assert_eq!(open(&tmp).rpc("mobile.prefs.get", json!({})).unwrap()["sharedSettings"], shared);
        assert_eq!(open(&tmp).rpc("mobile.prefs.set", json!({"sharedSettings": [1]})).unwrap_err().code(), "INVALID");
        assert!(pref("sharedSettings").is_none());
    }

    #[test]
    fn invalid_history_and_limits_are_rejected_atomically() {
        let tmp = tempfile::tempdir().unwrap();
        let e = open(&tmp);
        let before = e.rpc("mobile.prefs.get", json!({})).unwrap();
        let filter = json!({"type":"folder", "value":"Inbox", "timestamp":1});
        for bad in [
            json!({"searchHistoryLimit":19}), json!({"searchHistoryLimit":501}), json!({"topFiltersLimit":51}),
            json!({"filterHistoryPeriodDays":29}), json!({"filterHistoryPeriodDays":366}), json!({"emailListGrouping":"bad"}),
            json!({"searchHistory":[null]}), json!({"searchHistory":["a".repeat(4097)]}), json!({"searchHistory":vec!["x";501]}),
            json!({"searchHistory":vec!["x".repeat(4096); 129]}), json!({"filterUsageHistory":vec![filter;1001]}),
            json!({"filterUsageHistory":[{"type":"bad","value":"hello","timestamp":100}]}),
            json!({"filterUsageHistory":[{"type":"folder","value":"Inbox","timestamp":-1}]}),
            json!({"filterUsageHistory":[{"type":"folder","value":"Inbox","timestamp":1,"extra":1}]}),
        ] {
            let mut update = bad;
            update["topFiltersLimit"] = update.get("topFiltersLimit").cloned().unwrap_or(json!(5));
            assert_eq!(e.rpc("mobile.prefs.set", update).unwrap_err().code(), "INVALID");
        }
        assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap(), before);
        e.write(|c| put_in(c, "filterUsageHistory", "[null]")).unwrap();
        e.write(|c| put_in(c, "searchHistory", "broken")).unwrap();
        assert_eq!(e.rpc("mobile.prefs.get", json!({})).unwrap(), before);
    }
}
