//! The desktop's settings in a phone bundle: the global ones ([`PhoneSettings`], applied by the
//! phone on the first import that carries them) and each account's own
//! ([`PhoneAccountSettings`], applied to accounts new on the phone).
//!
//! Every field is optional and read leniently ([`lenient`]): a newer desktop that changes a
//! field's shape loses that field, never the import. An older phone ignores the whole block
//! (the bundle has no `deny_unknown_fields`), an older desktop sends none.
//!
//! The settings take up to about half the code ([`SETTINGS_BUDGET_BYTES`]): when they do not fit,
//! [`fit`] drops the contacts first, then pictures (inline in signatures, and the accounts' own), then the quick
//! action layout, folder colours and shared choices, then templates, then signatures, then the
//! rest of the settings, and says what went ([`LeftOut`]) so the desktop can show it. Accounts and
//! their secrets are never dropped for settings.
use super::PhoneBundle;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::io::Write;
use zeroize::Zeroize;

/// A field read as JSON first, then as `T`: a value of another shape is `None`, not an error.
pub(crate) fn lenient<'de, D: Deserializer<'de>, T: DeserializeOwned>(d: D) -> Result<Option<T>, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(serde_json::from_value(v).ok())
}

/// [`lenient`] for a struct: only a JSON object is one (serde would also read a list by position).
pub(crate) fn lenient_object<'de, D: Deserializer<'de>, T: DeserializeOwned>(d: D) -> Result<Option<T>, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(v.is_object().then(|| serde_json::from_value(v).ok()).flatten())
}

/// One of the desktop's message templates.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PhoneTemplate {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub body: String,
}

/// A sender whose mail notifies through quiet hours (or is marked important).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneImportantSender {
    #[serde(rename = "match")]
    pub matches: String,
    #[serde(default)]
    pub through_quiet_hours: bool,
}

/// The desktop's global settings the phone takes, in the desktop's own value vocabulary (the
/// phone maps values it does not have). Wire names are the desktop setting names.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneSettings {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub language: Option<String>,
    /// `light` | `dark`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub theme: Option<String>,
    /// `graphite` | `indigo` | `teal` | `mono` | `slate` | `stone` | `sage` | `clay`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub palette: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub email_viewer_theme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub date_format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub custom_date_format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub time_format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub thread_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub thread_sort_order: Option<String>,
    /// Mail view: `list` | `chat`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub view_style: Option<String>,
    /// `purple` | `teal`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub app_icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub mark_as_read_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub mark_as_read_delay: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub confirm_before_delete: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub after_delete_select: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub swipe_left_action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub swipe_right_action: Option<String>,
    /// Seconds a sent message waits (undo send); 0 sends at once.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub send_delay: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub auto_save_drafts: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub attachment_reminder: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub default_signature_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub hold_external_content: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub link_safety_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub link_safety_click_confirm: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub tracker_blocking_enabled: Option<bool>,
    /// Account pictures from Gravatar (desktop's `gravatarEnabled`): off on desktop, off on the phone.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub gravatar_enabled: Option<bool>,
    /// Search index: body words.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub search_index_bodies: Option<bool>,
    /// Search index: attachment text (Premium on both).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub search_index_attachments: Option<bool>,
    /// `notificationSettings.showPreview`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub notification_preview: Option<bool>,
    /// `notificationSettings.importantSenders`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub important_senders: Option<Vec<PhoneImportantSender>>,
    /// `emailTemplates`, at most [`MAX_TEMPLATES`].
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub templates: Option<Vec<PhoneTemplate>>,
    /// One of desktop's `TEXT_SCALES`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub text_scale: Option<f64>,
    /// An `APP_FONTS` id, or `google:<Family>` (which the phone does not take).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub app_font: Option<String>,
    /// `comfortable` | `compact`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub list_density: Option<String>,
    /// 0 to 3 lines of the message's text under each row.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub list_preview_lines: Option<u32>,
    /// `smart` | `always-show` | `always-hide` | `collapsed`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub signature_display: Option<String>,
    /// `icon-only` | `icon-label` | `text-only`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub action_button_display: Option<String>,
    /// Desktop's trackpad swipes; the phone's touch swipes.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub trackpad_swipe_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub refresh_on_launch: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub auto_download_attachments: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub after_delete_same_account: Option<bool>,
    /// `notificationSettings.sound`: a Mac sound's name, or `none` (silent).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub notification_sound: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub badge_enabled: Option<bool>,
    /// `unread` | `total`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub badge_mode: Option<String>,
    /// The action ids of `quickActions.defaults.reader` (the desktop's reader toolbar), in order,
    /// in the desktop's vocabulary: the phone maps them onto its viewer bar.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub quick_actions_reader: Option<Vec<String>>,
    /// The list row's and the selection bar's quick actions as the desktop keeps them
    /// (`quickActions`: `{ defaults: { row, selection }, overrides? }`, the shape of
    /// `src/utils/quickActions.js`): the phone's wheel and bulk bar are drawn from it. An object
    /// of at most [`MAX_QUICK_ACTIONS_BYTES`], else none.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub quick_actions: Option<Value>,
    /// `colorful` | `theme`: desktop's `folderIconStyle`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub folder_icon_style: Option<String>,
    /// Desktop's `folderIconColors` (`{ "<account>|<folder path>": "#rrggbb" }`) with each key's
    /// account named by its address, the one name both devices share (the desktop's account ids
    /// mean nothing on the phone). An object; of more than [`MAX_FOLDER_COLORS`] picks or
    /// [`MAX_FOLDER_COLORS_BYTES`] of JSON it keeps the first that fit (the phone refuses a
    /// bigger map whole, so an import never ends with none).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub folder_icon_colors: Option<Value>,
    /// `aiSettings` when its provider is an endpoint ([`PhoneAiEndpoint`]).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub ai_endpoint: Option<PhoneAiEndpoint>,
    /// The Custom palette's colours (themeStore `customPalette`); the phone checks them key by key.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub custom_palette: Option<Value>,
    /// Any other desktop setting, under its desktop name: the phone takes each one its own
    /// preferences have under that name and accept, and leaves out the rest. How a setting both
    /// apps share travels without a field of its own. At most [`MAX_PREFS_BYTES`] of JSON.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub prefs: Option<serde_json::Map<String, Value>>,
    /// The choices the phone keeps in its shared settings store under the desktop's own names
    /// (its engine names which it takes): a value, or null for one at the desktop's default. A map
    /// by account names each account by its address. At most [`MAX_SHARED_BYTES`] of JSON.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub shared: Option<serde_json::Map<String, Value>>,
    /// The saved contacts as one vCard text (the Contacts export), added by the daemon. Left out
    /// whole when it takes more than [`CONTACTS_BUDGET_BYTES`] of the code.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub contacts: Option<String>,
}

/// The desktop's AI setup when its provider is an OpenAI-compatible endpoint (`aiSettings`), the
/// phone's one provider: the switch, URL, model and whether a reviewed endpoint skips the review.
/// The daemon adds the key. Never the desktop's consent: the phone's owner reviews what leaves it
/// there. The phone leaves out a loopback URL, and its key with it. Debug leaves the key out.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneAiEndpoint {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub endpoint_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub endpoint_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub skip_preview: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub key: Option<String>,
}

impl Drop for PhoneAiEndpoint {
    fn drop(&mut self) {
        if let Some(k) = self.key.as_mut() {
            k.zeroize();
        }
    }
}

impl std::fmt::Debug for PhoneAiEndpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PhoneAiEndpoint")
            .field("enabled", &self.enabled)
            .field("endpoint_url", &self.endpoint_url)
            .field("endpoint_model", &self.endpoint_model)
            .field("skip_preview", &self.skip_preview)
            .field("key", &self.key.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

/// An account's signature: the desktop's html and text, and whether it is on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PhoneSignature {
    #[serde(default)]
    pub html: String,
    #[serde(default)]
    pub text: String,
    #[serde(default = "yes")]
    pub enabled: bool,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PhoneAlias {
    pub address: String,
    #[serde(default)]
    pub name: String,
    /// `manual` | `detected` | `provider`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub source: Option<String>,
    /// The alias's own signature, used in place of the account's.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub signature: Option<PhoneAliasSignature>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PhoneAliasSignature {
    #[serde(default)]
    pub html: String,
    #[serde(default)]
    pub text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PhoneQuietHours {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub start: String,
    #[serde(default)]
    pub end: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneAccountNotifications {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub folders: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub quiet_hours: Option<PhoneQuietHours>,
}

/// An account's daily data limits, desktop's `transferLimits` entry. No limit is the provider's
/// own, or none.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneDataLimits {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub cap_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub warn_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub daily_down_limit_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub daily_up_limit_bytes: Option<u64>,
}

/// One account's own settings.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneAccountSettings {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub signature: Option<PhoneSignature>,
    /// The default From: empty is the login.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub send_as: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub aliases: Option<Vec<PhoneAlias>>,
    /// Addresses the user said are not theirs: never offered as an alias again.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub dismissed_aliases: Option<Vec<String>>,
    /// The account's own picture, a small image data URL.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub sent_folder_override: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub notifications: Option<PhoneAccountNotifications>,
    /// `1m` | `3m` | `6m` | `12m` | `all` ([`offline_window`]).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient")]
    pub offline_window: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "lenient_object")]
    pub data_limits: Option<PhoneDataLimits>,
}

impl PhoneAccountSettings {
    fn is_empty(&self) -> bool {
        *self == PhoneAccountSettings::default()
    }
}

/// The most templates a code carries.
pub const MAX_TEMPLATES: usize = 500;
/// The most folder colour picks a code carries.
pub const MAX_FOLDER_COLORS: usize = 300;
/// The most JSON bytes of folder colour picks a code carries. Under what the phone stores (32 KiB
/// in its `folderIconColors` preference), with room for its account ids replacing the addresses.
pub const MAX_FOLDER_COLORS_BYTES: usize = 24 * 1024;
/// The most JSON bytes of the quick action configuration a code carries.
pub const MAX_QUICK_ACTIONS_BYTES: usize = 32 * 1024;
/// The most characters of one template body or signature html read, far above what a code holds:
/// [`fit`] decides what goes. A cut here would end a signature inside its picture's tag.
pub const MAX_TEXT_CHARS: usize = 1024 * 1024;
/// Most JSON bytes of [`PhoneSettings::prefs`] carried; a bigger map is left out whole.
pub const MAX_PREFS_BYTES: usize = 16 * 1024;
/// Most JSON bytes of [`PhoneSettings::custom_palette`] carried.
pub const MAX_CUSTOM_PALETTE_BYTES: usize = 4 * 1024;
/// Most JSON bytes of [`PhoneSettings::shared`] carried; a bigger map is left out whole.
pub const MAX_SHARED_BYTES: usize = 64 * 1024;
/// Deflated bytes the settings may add to a code: what the tags, fields, views and Auto Tag rules
/// leave of [`super::MAX_FRAMES`]. Real templates and signatures need a few frames of it.
pub const SETTINGS_BUDGET_BYTES: usize = 48 * super::frames::CHUNK_BYTES;
/// Deflated bytes of it the contacts may take, a few hundred of them: more makes the code too long
/// to hold a phone at, and the Contacts page exports them as a file.
pub const CONTACTS_BUDGET_BYTES: usize = 20 * super::frames::CHUNK_BYTES;
/// Plain JSON bytes the settings may add: well under what the phone inflates
/// ([`super::MAX_PLAIN_BYTES`]), whatever it deflates to.
pub const SETTINGS_PLAIN_BYTES: usize = 256 * 1024;

/// The phone's offline window for a desktop fetch mode (`fetchModes[id]`, else `fetchMode`) and
/// `localCacheDurationMonths`: `hoarder` keeps everything, `keepRecent` its months (the nearest of
/// 1, 3, 6 and 12; a tie takes the longer), anything else three months.
pub fn offline_window(fetch_mode: Option<&str>, months: Option<f64>) -> &'static str {
    match fetch_mode {
        Some("hoarder") => "all",
        Some("keepRecent") => match months {
            Some(m) if m.is_finite() && m > 0.0 => {
                let mut best = (f64::INFINITY, "3m");
                for (n, tag) in [(1.0, "1m"), (3.0, "3m"), (6.0, "6m"), (12.0, "12m")] {
                    let d = (m - n).abs();
                    if d <= best.0 {
                        best = (d, tag);
                    }
                }
                best.1
            }
            _ => "3m",
        },
        _ => "3m",
    }
}

fn clip(s: &mut String, max: usize) {
    if let Some((i, _)) = s.char_indices().nth(max) {
        s.truncate(i);
    }
}

/// The global settings from the desktop's snapshot, capped.
pub fn global_settings(v: Option<&Value>) -> Option<PhoneSettings> {
    let mut s: PhoneSettings = serde_json::from_value(v.filter(|v| v.is_object())?.clone()).ok()?;
    if s.quick_actions.as_ref().is_some_and(|q| q.to_string().len() > MAX_QUICK_ACTIONS_BYTES) {
        s.quick_actions = None;
    }
    s.folder_icon_colors = s.folder_icon_colors.take().and_then(fit_folder_colors);
    if s.prefs.as_ref().is_some_and(|p| Value::Object(p.clone()).to_string().len() > MAX_PREFS_BYTES) {
        s.prefs = None;
    }
    if s.custom_palette.as_ref().is_some_and(|p| p.to_string().len() > MAX_CUSTOM_PALETTE_BYTES) {
        s.custom_palette = None;
    }
    if s.shared.as_ref().is_some_and(|p| Value::Object(p.clone()).to_string().len() > MAX_SHARED_BYTES) {
        s.shared = None;
    }
    if let Some(t) = s.templates.as_mut() {
        t.truncate(MAX_TEMPLATES);
        for tpl in t.iter_mut() {
            clip(&mut tpl.name, 200);
            clip(&mut tpl.body, MAX_TEXT_CHARS);
        }
        if t.is_empty() {
            s.templates = None;
        }
    }
    (s != PhoneSettings::default()).then_some(s)
}

/// The picks of `colors` that fit a code: the first [`MAX_FOLDER_COLORS`] picks within
/// [`MAX_FOLDER_COLORS_BYTES`] of JSON. `None` for anything but an object, or when no pick fits.
fn fit_folder_colors(colors: Value) -> Option<Value> {
    let Value::Object(all) = colors else { return None };
    let mut kept = serde_json::Map::new();
    let mut bytes = 2; // the braces
    for (key, color) in all {
        // `"key":"color",` as JSON writes it (escapes counted)
        let add = Value::String(key.clone()).to_string().len() + color.to_string().len() + 2;
        if kept.len() >= MAX_FOLDER_COLORS || bytes + add > MAX_FOLDER_COLORS_BYTES {
            break;
        }
        bytes += add;
        kept.insert(key, color);
    }
    (!kept.is_empty()).then_some(Value::Object(kept))
}

/// One account's settings from the desktop's account object: its `phoneSettings` block, with the
/// offline window from its `fetchMode` and `cacheMonths`.
pub fn account_settings(a: &Value) -> Option<PhoneAccountSettings> {
    let block = a.get("phoneSettings").filter(|b| b.is_object());
    let mut s: PhoneAccountSettings = block.and_then(|b| serde_json::from_value(b.clone()).ok()).unwrap_or_default();
    if let Some(sig) = s.signature.as_mut() {
        clip(&mut sig.html, MAX_TEXT_CHARS);
        clip(&mut sig.text, MAX_TEXT_CHARS);
    }
    if s.image.as_deref().is_some_and(|i| !crate::gravatar::own_picture_ok(i)) {
        s.image = None;
    }
    if let Some(b) = block {
        let mode = b.get("fetchMode").and_then(Value::as_str);
        let months = b.get("cacheMonths").and_then(Value::as_f64);
        if mode.is_some() || months.is_some() {
            s.offline_window = Some(offline_window(mode, months).to_string());
        }
    }
    (!s.is_empty()).then_some(s)
}

/// `html` without its `<img>` tags whose source is a `data:` URI (an image pasted into a
/// signature, often far bigger than the rest of the code).
pub fn strip_data_images(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len());
    let mut at = 0;
    while let Some(rel) = lower[at..].find("<img") {
        let start = at + rel;
        let end = lower[start..].find('>').map_or(html.len(), |e| start + e + 1);
        out.push_str(&html[at..start]);
        let tag = &lower[start..end];
        if !tag.contains("data:") {
            out.push_str(&html[start..end]);
        }
        at = end;
    }
    out.push_str(&html[at..]);
    out
}

/// Deflated length of `bundle` as JSON (what the code carries, before the fixed sealing overhead)
/// and the JSON's own length. The JSON (passwords and tokens in it) is streamed into the encoder
/// and never held: a buffer that grows reallocates and leaves the old block, secrets and all,
/// unwiped.
pub(super) fn deflated_len<T: Serialize>(bundle: &T) -> Option<(usize, usize)> {
    let mut counter = Counter(0);
    let json_len = {
        let enc = flate2::write::DeflateEncoder::new(&mut counter, flate2::Compression::best());
        let mut plain = Counted { n: 0, inner: enc };
        serde_json::to_writer(&mut plain, bundle).ok()?;
        let Counted { n, inner } = plain;
        inner.finish().ok()?;
        n
    };
    Some((counter.0, json_len))
}

/// Passes writes on to `inner`, counting the bytes.
struct Counted<W> {
    n: usize,
    inner: W,
}

impl<W: Write> Write for Counted<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.n += n;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

struct Counter(usize);

impl Write for Counter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// What of the desktop's a code had no room for, in the words the desktop shows it by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum LeftOut {
    Contacts,
    /// Pictures inside signatures, and the accounts' own.
    Pictures,
    /// Quick actions, folder colours and the shared choices.
    Layout,
    Templates,
    Signatures,
    /// Every other setting.
    Settings,
    Tags,
    Fields,
    Views,
    AutoTags,
}

/// The signature htmls of every account and alias.
fn signature_htmls(b: &mut PhoneBundle) -> impl Iterator<Item = &mut String> {
    b.accounts.iter_mut().filter_map(|a| a.settings.as_mut()).flat_map(|s| {
        let aliases = s.aliases.iter_mut().flatten().filter_map(|a| a.signature.as_mut()).map(|sig| &mut sig.html);
        s.signature.as_mut().map(|sig| &mut sig.html).into_iter().chain(aliases)
    })
}

fn drop_contacts(b: &mut PhoneBundle) -> bool {
    b.settings.as_mut().is_some_and(|s| s.contacts.take().is_some())
}

fn drop_pictures(b: &mut PhoneBundle) -> bool {
    let mut cut = false;
    for html in signature_htmls(b) {
        let bare = strip_data_images(html);
        cut |= bare != *html;
        *html = bare;
    }
    for s in b.accounts.iter_mut().filter_map(|a| a.settings.as_mut()) {
        cut |= s.image.take().is_some();
    }
    cut
}

fn drop_layout(b: &mut PhoneBundle) -> bool {
    b.settings.as_mut().is_some_and(|s| s.quick_actions.take().is_some() | s.folder_icon_colors.take().is_some() | s.shared.take().is_some())
}

fn drop_templates(b: &mut PhoneBundle) -> bool {
    b.settings.as_mut().is_some_and(|s| s.templates.take().is_some())
}

fn drop_signatures(b: &mut PhoneBundle) -> bool {
    let mut cut = false;
    for s in b.accounts.iter_mut().filter_map(|a| a.settings.as_mut()) {
        cut |= s.signature.take().is_some();
        for a in s.aliases.iter_mut().flatten() {
            cut |= a.signature.take().is_some();
        }
    }
    cut
}

/// Cuts `bundle`'s settings until they fit the code's settings budget: deflated, they add at most
/// [`SETTINGS_BUDGET_BYTES`]; inflated, at most [`SETTINGS_PLAIN_BYTES`]; and the whole code stays
/// within [`super::MAX_FRAMES`]. Drops the contacts, then pictures, then the layout, then templates, then signatures,
/// then every setting, and answers what went. Never touches an account's sign-in. Deflates only
/// (no sealing), so it is cheap.
pub fn fit(bundle: &mut PhoneBundle) -> Vec<LeftOut> {
    let bare = {
        let mut b = bundle.clone();
        strip_all(&mut b);
        deflated_len(&b)
    };
    let Some((bare_deflated, bare_plain)) = bare else {
        strip_all(bundle);
        return vec![LeftOut::Settings];
    };
    let fits = |b: &PhoneBundle| {
        deflated_len(b).is_some_and(|(d, p)| {
            let frames = (d + super::SEALED_OVERHEAD).div_ceil(super::frames::CHUNK_BYTES);
            d.saturating_sub(bare_deflated) <= SETTINGS_BUDGET_BYTES
                && p.saturating_sub(bare_plain) <= SETTINGS_PLAIN_BYTES
                && frames <= super::MAX_FRAMES
        })
    };
    let steps: [(LeftOut, fn(&mut PhoneBundle) -> bool); 6] = [
        (LeftOut::Contacts, drop_contacts),
        (LeftOut::Pictures, drop_pictures),
        (LeftOut::Layout, drop_layout),
        (LeftOut::Templates, drop_templates),
        (LeftOut::Signatures, drop_signatures),
        (LeftOut::Settings, |b| {
            strip_all(b);
            true
        }),
    ];
    let mut left = Vec::new();
    if bundle.settings.as_ref().is_some_and(|s| s.contacts.is_some()) {
        let mut without = bundle.clone();
        drop_contacts(&mut without);
        let size = |b: &PhoneBundle| deflated_len(b).map_or(0, |(d, _)| d);
        if size(bundle).saturating_sub(size(&without)) > CONTACTS_BUDGET_BYTES {
            *bundle = without;
            left.push(LeftOut::Contacts);
        }
    }
    for (what, cut) in steps {
        if fits(bundle) {
            break;
        }
        if cut(bundle) {
            left.push(what);
        }
    }
    left
}

fn strip_all(b: &mut PhoneBundle) {
    b.settings = None;
    for a in b.accounts.iter_mut() {
        a.settings = None;
    }
}
