//! The RPC dispatch table. `TABLE` is the single place a method is registered;
//! `methods.json` must list exactly its names (a test checks it).

use crate::db::{Engine, SCHEMA_VERSION};
use mailvault_core::send::schedule::ScheduleRefusal;
use rusqlite::OptionalExtension;
use serde::de::DeserializeOwned;
use serde::ser::SerializeStruct;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fmt;

const MAX_PAGE: u64 = 200;

/// Serialized as `{ code: "UNSUPPORTED"|"INVALID"|"INTERNAL"|"TOO_LARGE"|"ATTACHMENT_MISSING"|
/// "SEARCH_UNAVAILABLE"|<a Premium code>|"PREMIUM_REQUIRED"|"SCHEDULE_TOO_FAR", message }`, and `TOO_LARGE` with `data: { limitBytes }`;
/// the shell forwards it to JS unchanged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RpcError {
    Unsupported { method: String },
    Invalid(String),
    Internal(String),
    /// A send's attachments are over the account's limit: `limit_bytes` of attachments
    /// (`compose::attachment_limit`).
    TooLarge { message: String, limit_bytes: u64 },
    /// A send or draft names an attachment handle that does not resolve to a picked file.
    AttachmentMissing(String),
    /// `search.db` could not be opened this run; the rest of the engine works.
    SearchUnavailable,
    /// A Premium call failed (`premium.rs`): `NETWORK` (the cache stays), `REFUSED` (the server
    /// says the receipt is invalid), `CODE_WRONG`, `CODE_EXPIRED`, `RATE_LIMITED`,
    /// `DEVICE_REPLACED` (another device took this one's web place), `INSTALL_LIMIT` (a Restore the
    /// server would not add to a purchase already on its most installs), `PREMIUM_REQUIRED` (a
    /// follow-up reminder asked for without Premium). The message is fixed text,
    /// never the server's.
    Premium(&'static str),
    /// A send-later time core's `send::schedule::schedule_allowed` refused: its code
    /// ([`ScheduleRefusal::code`]: `PREMIUM_REQUIRED`, `SCHEDULE_TOO_FAR`).
    Schedule(ScheduleRefusal),
}

/// The fixed message of a Premium code.
fn premium_message(code: &str) -> &'static str {
    match code {
        "NETWORK" => "the billing service could not be reached",
        "REFUSED" => "the purchase was not accepted",
        "CODE_WRONG" => "the code is wrong",
        "CODE_EXPIRED" => "the code has expired",
        "RATE_LIMITED" => "too many tries, wait a moment",
        "DEVICE_REPLACED" => "another device took this device's place",
        "INSTALL_LIMIT" => "this purchase is already in use on the most devices it allows",
        "PREMIUM_REQUIRED" => "this needs Premium",
        _ => "premium check failed",
    }
}

impl RpcError {
    pub fn code(&self) -> &'static str {
        match self {
            RpcError::Unsupported { .. } => "UNSUPPORTED",
            RpcError::Invalid(_) => "INVALID",
            RpcError::Internal(_) => "INTERNAL",
            RpcError::TooLarge { .. } => "TOO_LARGE",
            RpcError::AttachmentMissing(_) => "ATTACHMENT_MISSING",
            RpcError::SearchUnavailable => "SEARCH_UNAVAILABLE",
            RpcError::Premium(code) => *code,
            RpcError::Schedule(r) => r.code(),
        }
    }
}

impl fmt::Display for RpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RpcError::Unsupported { method } => write!(f, "unsupported method: {method}"),
            RpcError::Invalid(m) | RpcError::Internal(m) | RpcError::TooLarge { message: m, .. } | RpcError::AttachmentMissing(m) => {
                f.write_str(m)
            }
            RpcError::SearchUnavailable => f.write_str("search is unavailable"),
            RpcError::Premium(code) => f.write_str(premium_message(code)),
            RpcError::Schedule(ScheduleRefusal::PremiumRequired) => f.write_str("a send more than 5 minutes ahead needs Premium"),
            RpcError::Schedule(ScheduleRefusal::TooFar) => f.write_str("a send can be held back for at most a day"),
        }
    }
}

impl std::error::Error for RpcError {}

impl Serialize for RpcError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let limit = match self {
            RpcError::TooLarge { limit_bytes, .. } => Some(*limit_bytes),
            _ => None,
        };
        let mut st = s.serialize_struct("RpcError", if limit.is_some() { 3 } else { 2 })?;
        st.serialize_field("code", self.code())?;
        st.serialize_field("message", &self.to_string())?;
        if let Some(limit) = limit {
            st.serialize_field("data", &json!({ "limitBytes": limit }))?;
        }
        st.end()
    }
}

pub(crate) type Handler = fn(&Engine, Value) -> Result<Value, RpcError>;

/// Keep sorted by name, like `methods.json`. `methods.json` lists the perf-gate build's table;
/// a shipping build answers the perf-gate-only methods (`mobile.debug.*`, `mobile.perf.report`)
/// with `Unsupported`.
#[cfg(feature = "perf-gate")]
const TABLE: &[(&str, Handler)] = &[
    ("mobile.accountSettings.get", crate::account_settings::get),
    ("mobile.accountSettings.set", crate::account_settings::set),
    ("mobile.accounts.add", crate::accounts::add),
    ("mobile.accounts.list", crate::accounts::list),
    ("mobile.accounts.remove", crate::accounts::remove),
    ("mobile.accounts.retrySignIn", crate::hold::retry),
    ("mobile.accounts.switchTransport", crate::oauth::switch_transport),
    ("mobile.accounts.revocable", crate::accounts::revocable),
    ("mobile.accounts.test", crate::accounts::test),
    ("mobile.accounts.update", crate::accounts::update),
    ("mobile.actions.apply", crate::actions::apply),
    ("mobile.actions.discard", crate::actions::discard),
    ("mobile.actions.pending", crate::actions::pending),
    ("mobile.actions.retry", crate::actions::retry),
    ("mobile.ai.dismissQuickReplies", crate::ai::dismiss_quick_replies),
    ("mobile.ai.generate", crate::ai::generate_prompt),
    ("mobile.ai.probe", crate::ai::probe),
    ("mobile.ai.prompt", crate::ai::prompt),
    ("mobile.ai.quickReplies", crate::ai::quick_replies),
    ("mobile.ai.run", crate::ai::run),
    ("mobile.ai.setKey", crate::ai::set_key),
    ("mobile.ai.status", crate::ai::status),
    ("mobile.aliases.discover", crate::aliases::discover),
    ("mobile.aliases.dismiss", crate::aliases::dismiss),
    ("mobile.aliases.refresh", crate::aliases::refresh),
    ("mobile.app.state", crate::live::app_state),
    ("mobile.archive.add", crate::archive::add),
    ("mobile.archive.list", crate::archive::list),
    ("mobile.archive.remove", crate::archive::remove),
    ("mobile.attachment.cancel", crate::attachments::cancel),
    ("mobile.attachment.fetch", crate::attachments::fetch),
    ("mobile.attachment.lease", crate::attachments::lease),
    ("mobile.attachment.local", crate::attachments::local),
    ("mobile.attachment.release", crate::attachments::release),
    ("mobile.autoTags.backfill", crate::auto_tags::backfill),
    ("mobile.autoTags.create", crate::auto_tags::create),
    ("mobile.autoTags.delete", crate::auto_tags::delete),
    ("mobile.autoTags.list", crate::auto_tags::list),
    ("mobile.autoTags.preview", crate::auto_tags::preview),
    ("mobile.autoTags.status", crate::auto_tags::status),
    ("mobile.autoTags.undoBackfill", crate::auto_tags::undo_backfill),
    ("mobile.autoTags.update", crate::auto_tags::update),
    ("mobile.bimi.logo", crate::bimi::logo),
    ("mobile.body.classifyLinks", crate::body_scan::classify_links),
    ("mobile.body.scan", crate::body_scan::scan),
    ("mobile.body.verdicts", crate::body_scan::verdicts),
    ("mobile.chat.people", crate::chat::people),
    ("mobile.chat.topics", crate::chat::topics),
    ("mobile.compose.addPicture", crate::compose::add_picture),
    ("mobile.compose.picture", crate::compose::picture),
    ("mobile.compose.prepare", crate::compose::prepare),
    ("mobile.compose.send", crate::compose::send),
    ("mobile.contacts.top", crate::contacts::top),
    ("mobile.dataUsage.get", crate::usage::get),
    ("mobile.dataUsage.set", crate::usage::set),
    ("mobile.debug.probe", debug_probe),
    ("mobile.debug.secretsRoundTrip", debug_secrets_round_trip),
    ("mobile.deleted.discard", crate::bin::discard),
    ("mobile.deleted.list", crate::bin::list),
    ("mobile.deleted.recover", crate::bin::recover),
    ("mobile.dkimKey", crate::dns::dkim_key),
    ("mobile.dnsMailHealth", crate::dns::mail_health),
    ("mobile.drafts.delete", crate::compose::drafts_delete),
    ("mobile.drafts.get", crate::compose::drafts_get),
    ("mobile.drafts.list", crate::compose::drafts_list),
    ("mobile.drafts.save", crate::compose::drafts_save),
    ("mobile.folders.create", crate::folder_ops::create),
    ("mobile.folders.delete", crate::folder_ops::delete),
    ("mobile.folders.list", crate::sync::folders_list),
    ("mobile.folders.move", crate::folder_ops::move_folder),
    ("mobile.folders.rename", crate::folder_ops::rename),
    ("mobile.fields.copy", crate::fields::copy),
    ("mobile.fields.delete", crate::fields::delete),
    ("mobile.fields.list", crate::fields::list),
    ("mobile.fields.optionUsage", crate::fields::option_usage),
    ("mobile.fields.reorder", crate::fields::reorder),
    ("mobile.fields.save", crate::fields::save),
    ("mobile.fields.set", crate::fields::set),
    ("mobile.fields.values", crate::fields::values),
    ("mobile.followup.dismiss", crate::followup::dismiss),
    ("mobile.followup.list", crate::followup::list),
    ("mobile.followup.seen", crate::followup::seen),
    ("mobile.fonts.download", crate::fonts::download),
    ("mobile.fonts.list", crate::fonts::list),
    ("mobile.fonts.read", crate::fonts::read),
    ("mobile.fonts.remove", crate::fonts::remove),
    ("mobile.gravatar.get", crate::gravatar::get),
    ("mobile.lifecycle.deliverTip", crate::lifecycle::deliver_tip),
    ("mobile.lifecycle.dismiss", crate::lifecycle::dismiss),
    ("mobile.lifecycle.markSeen", crate::lifecycle::mark_seen),
    ("mobile.lifecycle.resetTips", crate::lifecycle::reset_tips),
    ("mobile.lifecycle.sync", crate::lifecycle::sync),
    ("mobile.logs.clear", crate::logs::clear),
    ("mobile.logs.get", crate::logs::get),
    ("mobile.message.body", crate::body::message_body),
    ("mobile.message.inlineImages", crate::attachments::inline_images),
    ("mobile.message.raw", crate::body::message_raw),
    ("mobile.message.verifySender", crate::sender::verify),
    ("mobile.messages.page", messages_page),
    ("mobile.messages.find", messages_find),
    ("mobile.messages.months", messages_months),
    ("mobile.messages.thread", messages_thread),
    ("mobile.netActivity.list", crate::net_activity::list),
    ("mobile.netActivity.setRetention", crate::net_activity::set_retention),
    ("mobile.network.state", crate::offline::network),
    ("mobile.oauth.begin", crate::oauth::begin),
    ("mobile.oauth.cancel", crate::oauth::cancel),
    ("mobile.oauth.finish", crate::oauth::finish),
    ("mobile.oauth.reauth", crate::oauth::reauth),
    ("mobile.ocrRecognizeLines", crate::ocr::recognize_lines),
    ("mobile.offline.clear", crate::offline::clear),
    ("mobile.offline.downloadNow", crate::offline::download_now),
    ("mobile.offline.get", crate::offline::get),
    ("mobile.offline.set", crate::offline::set),
    ("mobile.outbox.discard", crate::outbox::discard),
    ("mobile.outbox.get", crate::outbox::get),
    ("mobile.outbox.list", crate::outbox::list),
    ("mobile.outbox.reschedule", crate::outbox::reschedule),
    ("mobile.outbox.retry", crate::outbox::retry),
    ("mobile.outbox.toDraft", crate::outbox::to_draft),
    ("mobile.outbox.undo", crate::outbox::undo),
    ("mobile.perf.report", perf_report),
    ("mobile.pgp.importKey", crate::pgp::import_key),
    ("mobile.pgp.listKeys", crate::pgp::list_keys),
    ("mobile.pgp.removeKey", crate::pgp::remove_key),
    ("mobile.ping", ping),
    ("mobile.prefs.check", crate::settings::prefs_check),
    ("mobile.prefs.get", crate::settings::prefs_get),
    ("mobile.prefs.set", crate::settings::prefs_set),
    ("mobile.premium.devices", crate::premium::devices),
    ("mobile.premium.installId", crate::premium::install),
    ("mobile.premium.purchaseId", crate::premium::purchase_id),
    ("mobile.premium.refresh", crate::premium::refresh),
    ("mobile.premium.removeDevice", crate::premium::remove_device),
    ("mobile.premium.status", crate::premium::status),
    ("mobile.premium.verify", crate::premium::verify),
    ("mobile.premium.webSignIn.cancel", crate::premium::sign_in_cancel),
    ("mobile.premium.webSignIn.start", crate::premium::sign_in_start),
    ("mobile.premium.webSignIn.state", crate::premium::sign_in_state),
    ("mobile.premium.webSignIn.verify", crate::premium::sign_in_verify),
    ("mobile.premium.webSignIn.wait", crate::premium::sign_in_wait),
    ("mobile.premium.webSignOut", crate::premium::sign_out),
    ("mobile.resolveEmailSettings", crate::dns::resolve_email_settings),
    ("mobile.scheduled.suggestTz", crate::outbox::suggest_tz),
    ("mobile.search.cancel", crate::search::cancel),
    ("mobile.search.close", crate::search::close_words),
    ("mobile.search.local", crate::search::local),
    ("mobile.search.rebuild", crate::search::rebuild),
    ("mobile.search.server", crate::search::server),
    ("mobile.search.status", crate::search::status),
    ("mobile.search.suggest", crate::search::suggest),
    ("mobile.sender.insights", crate::sender::insights),
    ("mobile.settings.get", crate::settings::get),
    ("mobile.settings.set", crate::settings::set),
    ("mobile.smime.check", crate::smime::check),
    ("mobile.smime.distrustIssuer", crate::smime::distrust_issuer),
    ("mobile.smime.importContact", crate::smime::import_contact),
    ("mobile.smime.importIdentity", crate::smime::import_identity),
    ("mobile.smime.list", crate::smime::list),
    ("mobile.smime.removeContact", crate::smime::remove_contact),
    ("mobile.smime.removeIdentity", crate::smime::remove_identity),
    ("mobile.smime.setPrefs", crate::smime::set_prefs),
    ("mobile.smime.trustIssuer", crate::smime::trust_issuer),
    ("mobile.smime.withdrawn", crate::smime::is_withdrawn),
    ("mobile.snooze.cancel", crate::snooze::cancel),
    ("mobile.snooze.create", crate::snooze::create),
    ("mobile.snooze.list", crate::snooze::list),
    ("mobile.storage.get", crate::storage::get),
    ("mobile.sync.refresh", crate::sync::refresh),
    ("mobile.tags.assign", crate::tags::assign),
    ("mobile.tags.create", crate::tags::create),
    ("mobile.tags.delete", crate::tags::delete),
    ("mobile.tags.forMessages", crate::tags::for_messages),
    ("mobile.tags.list", crate::tags::list),
    ("mobile.tags.unassign", crate::tags::unassign),
    ("mobile.tags.update", crate::tags::update),
    ("mobile.tracking.stats", crate::tracking::stats),
    ("mobile.transfer.discard", crate::transfer_export::discard),
    ("mobile.explorer.browse", crate::explorer::browse),
    ("mobile.insights.messages", crate::insights::messages),
    ("mobile.insights.query", crate::insights::query),
    ("mobile.notes.list", crate::notes::list),
    ("mobile.people.contacts.names", crate::contacts::names),
    ("mobile.people.contacts.search", crate::contacts::search),
    ("mobile.people.create", crate::people::create),
    ("mobile.people.delete", crate::people::delete),
    ("mobile.people.exportVcf", crate::people::export_vcf),
    ("mobile.people.get", crate::people::get),
    ("mobile.people.importVcf", crate::people::import_vcf),
    ("mobile.people.journal", crate::people::journal),
    ("mobile.people.list", crate::people::list),
    ("mobile.people.merge", crate::people::merge),
    ("mobile.people.mergePreview", crate::people::merge_preview),
    ("mobile.people.messages", crate::people::messages),
    ("mobile.people.owners", crate::people::owners),
    ("mobile.people.proposals", crate::people::proposals),
    ("mobile.people.review.accept", crate::people::review_accept),
    ("mobile.people.review.dismiss", crate::people::review_dismiss),
    ("mobile.people.review.list", crate::people::review_list),
    ("mobile.people.senders", crate::people::senders),
    ("mobile.people.split", crate::people::split),
    ("mobile.people.stats", crate::people::stats),
    ("mobile.people.undo", crate::people::undo),
    ("mobile.people.update", crate::people::update),
    ("mobile.notes.setDone", crate::notes::set_done),
    ("mobile.export.file", crate::export_file::file),
    ("mobile.fetchRemoteAsset", crate::remote_asset::fetch),
    ("mobile.transfer.applyConfig", crate::settings_code::apply_config),
    ("mobile.transfer.export", crate::transfer_export::export),
    ("mobile.transfer.import", crate::transfer::import),
    ("mobile.transfer.settingsOpen", crate::settings_code::open),
    ("mobile.transfer.settingsQr", crate::settings_code::show),
    ("mobile.unsubscribe.list", crate::unsubscribe::list),
    ("mobile.unsubscribe.run", crate::unsubscribe::run),
    ("mobile.views.counts", crate::views::counts),
    ("mobile.views.delete", crate::views::delete),
    ("mobile.views.evaluate", crate::views::evaluate),
    ("mobile.views.folders", crate::views::folders),
    ("mobile.views.conversations", crate::views::conversations),
    ("mobile.views.holding", crate::views::holding),
    ("mobile.views.keywordDetail", crate::keywords::detail),
    ("mobile.views.keywords", crate::keywords::keywords),
    ("mobile.views.list", crate::views::list),
    ("mobile.views.pickerMembers", crate::views::picker_members),
    ("mobile.views.reorder", crate::views::reorder),
    ("mobile.views.save", crate::views::save),
    ("mobile.views.senders", crate::views::senders),
    ("mobile.views.setHidden", crate::views::set_hidden),
    ("mobile.views.suggestSenders", crate::views::suggest_senders),
    ("mobile.views.suggestTerms", crate::views::suggest_terms),
];
#[cfg(not(feature = "perf-gate"))]
const TABLE: &[(&str, Handler)] = &[
    ("mobile.accountSettings.get", crate::account_settings::get),
    ("mobile.accountSettings.set", crate::account_settings::set),
    ("mobile.accounts.add", crate::accounts::add),
    ("mobile.accounts.list", crate::accounts::list),
    ("mobile.accounts.remove", crate::accounts::remove),
    ("mobile.accounts.retrySignIn", crate::hold::retry),
    ("mobile.accounts.switchTransport", crate::oauth::switch_transport),
    ("mobile.accounts.revocable", crate::accounts::revocable),
    ("mobile.accounts.test", crate::accounts::test),
    ("mobile.accounts.update", crate::accounts::update),
    ("mobile.actions.apply", crate::actions::apply),
    ("mobile.actions.discard", crate::actions::discard),
    ("mobile.actions.pending", crate::actions::pending),
    ("mobile.actions.retry", crate::actions::retry),
    ("mobile.ai.dismissQuickReplies", crate::ai::dismiss_quick_replies),
    ("mobile.ai.generate", crate::ai::generate_prompt),
    ("mobile.ai.probe", crate::ai::probe),
    ("mobile.ai.prompt", crate::ai::prompt),
    ("mobile.ai.quickReplies", crate::ai::quick_replies),
    ("mobile.ai.run", crate::ai::run),
    ("mobile.ai.setKey", crate::ai::set_key),
    ("mobile.ai.status", crate::ai::status),
    ("mobile.aliases.discover", crate::aliases::discover),
    ("mobile.aliases.dismiss", crate::aliases::dismiss),
    ("mobile.aliases.refresh", crate::aliases::refresh),
    ("mobile.app.state", crate::live::app_state),
    ("mobile.archive.add", crate::archive::add),
    ("mobile.archive.list", crate::archive::list),
    ("mobile.archive.remove", crate::archive::remove),
    ("mobile.attachment.cancel", crate::attachments::cancel),
    ("mobile.attachment.fetch", crate::attachments::fetch),
    ("mobile.attachment.lease", crate::attachments::lease),
    ("mobile.attachment.local", crate::attachments::local),
    ("mobile.attachment.release", crate::attachments::release),
    ("mobile.autoTags.backfill", crate::auto_tags::backfill),
    ("mobile.autoTags.create", crate::auto_tags::create),
    ("mobile.autoTags.delete", crate::auto_tags::delete),
    ("mobile.autoTags.list", crate::auto_tags::list),
    ("mobile.autoTags.preview", crate::auto_tags::preview),
    ("mobile.autoTags.status", crate::auto_tags::status),
    ("mobile.autoTags.undoBackfill", crate::auto_tags::undo_backfill),
    ("mobile.autoTags.update", crate::auto_tags::update),
    ("mobile.bimi.logo", crate::bimi::logo),
    ("mobile.body.classifyLinks", crate::body_scan::classify_links),
    ("mobile.body.scan", crate::body_scan::scan),
    ("mobile.body.verdicts", crate::body_scan::verdicts),
    ("mobile.chat.people", crate::chat::people),
    ("mobile.chat.topics", crate::chat::topics),
    ("mobile.compose.addPicture", crate::compose::add_picture),
    ("mobile.compose.picture", crate::compose::picture),
    ("mobile.compose.prepare", crate::compose::prepare),
    ("mobile.compose.send", crate::compose::send),
    ("mobile.contacts.top", crate::contacts::top),
    ("mobile.dataUsage.get", crate::usage::get),
    ("mobile.dataUsage.set", crate::usage::set),
    ("mobile.deleted.discard", crate::bin::discard),
    ("mobile.deleted.list", crate::bin::list),
    ("mobile.deleted.recover", crate::bin::recover),
    ("mobile.dkimKey", crate::dns::dkim_key),
    ("mobile.dnsMailHealth", crate::dns::mail_health),
    ("mobile.drafts.delete", crate::compose::drafts_delete),
    ("mobile.drafts.get", crate::compose::drafts_get),
    ("mobile.drafts.list", crate::compose::drafts_list),
    ("mobile.drafts.save", crate::compose::drafts_save),
    ("mobile.folders.create", crate::folder_ops::create),
    ("mobile.folders.delete", crate::folder_ops::delete),
    ("mobile.folders.list", crate::sync::folders_list),
    ("mobile.folders.move", crate::folder_ops::move_folder),
    ("mobile.folders.rename", crate::folder_ops::rename),
    ("mobile.fields.copy", crate::fields::copy),
    ("mobile.fields.delete", crate::fields::delete),
    ("mobile.fields.list", crate::fields::list),
    ("mobile.fields.optionUsage", crate::fields::option_usage),
    ("mobile.fields.reorder", crate::fields::reorder),
    ("mobile.fields.save", crate::fields::save),
    ("mobile.fields.set", crate::fields::set),
    ("mobile.fields.values", crate::fields::values),
    ("mobile.followup.dismiss", crate::followup::dismiss),
    ("mobile.followup.list", crate::followup::list),
    ("mobile.followup.seen", crate::followup::seen),
    ("mobile.fonts.download", crate::fonts::download),
    ("mobile.fonts.list", crate::fonts::list),
    ("mobile.fonts.read", crate::fonts::read),
    ("mobile.fonts.remove", crate::fonts::remove),
    ("mobile.gravatar.get", crate::gravatar::get),
    ("mobile.lifecycle.deliverTip", crate::lifecycle::deliver_tip),
    ("mobile.lifecycle.dismiss", crate::lifecycle::dismiss),
    ("mobile.lifecycle.markSeen", crate::lifecycle::mark_seen),
    ("mobile.lifecycle.resetTips", crate::lifecycle::reset_tips),
    ("mobile.lifecycle.sync", crate::lifecycle::sync),
    ("mobile.logs.clear", crate::logs::clear),
    ("mobile.logs.get", crate::logs::get),
    ("mobile.message.body", crate::body::message_body),
    ("mobile.message.inlineImages", crate::attachments::inline_images),
    ("mobile.message.raw", crate::body::message_raw),
    ("mobile.message.verifySender", crate::sender::verify),
    ("mobile.messages.page", messages_page),
    ("mobile.messages.find", messages_find),
    ("mobile.messages.months", messages_months),
    ("mobile.messages.thread", messages_thread),
    ("mobile.netActivity.list", crate::net_activity::list),
    ("mobile.netActivity.setRetention", crate::net_activity::set_retention),
    ("mobile.network.state", crate::offline::network),
    ("mobile.oauth.begin", crate::oauth::begin),
    ("mobile.oauth.cancel", crate::oauth::cancel),
    ("mobile.oauth.finish", crate::oauth::finish),
    ("mobile.oauth.reauth", crate::oauth::reauth),
    ("mobile.ocrRecognizeLines", crate::ocr::recognize_lines),
    ("mobile.offline.clear", crate::offline::clear),
    ("mobile.offline.downloadNow", crate::offline::download_now),
    ("mobile.offline.get", crate::offline::get),
    ("mobile.offline.set", crate::offline::set),
    ("mobile.outbox.discard", crate::outbox::discard),
    ("mobile.outbox.get", crate::outbox::get),
    ("mobile.outbox.list", crate::outbox::list),
    ("mobile.outbox.reschedule", crate::outbox::reschedule),
    ("mobile.outbox.retry", crate::outbox::retry),
    ("mobile.outbox.toDraft", crate::outbox::to_draft),
    ("mobile.outbox.undo", crate::outbox::undo),
    ("mobile.pgp.importKey", crate::pgp::import_key),
    ("mobile.pgp.listKeys", crate::pgp::list_keys),
    ("mobile.pgp.removeKey", crate::pgp::remove_key),
    ("mobile.ping", ping),
    ("mobile.prefs.check", crate::settings::prefs_check),
    ("mobile.prefs.get", crate::settings::prefs_get),
    ("mobile.prefs.set", crate::settings::prefs_set),
    ("mobile.premium.devices", crate::premium::devices),
    ("mobile.premium.installId", crate::premium::install),
    ("mobile.premium.purchaseId", crate::premium::purchase_id),
    ("mobile.premium.refresh", crate::premium::refresh),
    ("mobile.premium.removeDevice", crate::premium::remove_device),
    ("mobile.premium.status", crate::premium::status),
    ("mobile.premium.verify", crate::premium::verify),
    ("mobile.premium.webSignIn.cancel", crate::premium::sign_in_cancel),
    ("mobile.premium.webSignIn.start", crate::premium::sign_in_start),
    ("mobile.premium.webSignIn.state", crate::premium::sign_in_state),
    ("mobile.premium.webSignIn.verify", crate::premium::sign_in_verify),
    ("mobile.premium.webSignIn.wait", crate::premium::sign_in_wait),
    ("mobile.premium.webSignOut", crate::premium::sign_out),
    ("mobile.resolveEmailSettings", crate::dns::resolve_email_settings),
    ("mobile.scheduled.suggestTz", crate::outbox::suggest_tz),
    ("mobile.search.cancel", crate::search::cancel),
    ("mobile.search.close", crate::search::close_words),
    ("mobile.search.local", crate::search::local),
    ("mobile.search.rebuild", crate::search::rebuild),
    ("mobile.search.server", crate::search::server),
    ("mobile.search.status", crate::search::status),
    ("mobile.search.suggest", crate::search::suggest),
    ("mobile.sender.insights", crate::sender::insights),
    ("mobile.settings.get", crate::settings::get),
    ("mobile.settings.set", crate::settings::set),
    ("mobile.smime.check", crate::smime::check),
    ("mobile.smime.distrustIssuer", crate::smime::distrust_issuer),
    ("mobile.smime.importContact", crate::smime::import_contact),
    ("mobile.smime.importIdentity", crate::smime::import_identity),
    ("mobile.smime.list", crate::smime::list),
    ("mobile.smime.removeContact", crate::smime::remove_contact),
    ("mobile.smime.removeIdentity", crate::smime::remove_identity),
    ("mobile.smime.setPrefs", crate::smime::set_prefs),
    ("mobile.smime.trustIssuer", crate::smime::trust_issuer),
    ("mobile.smime.withdrawn", crate::smime::is_withdrawn),
    ("mobile.snooze.cancel", crate::snooze::cancel),
    ("mobile.snooze.create", crate::snooze::create),
    ("mobile.snooze.list", crate::snooze::list),
    ("mobile.storage.get", crate::storage::get),
    ("mobile.sync.refresh", crate::sync::refresh),
    ("mobile.tags.assign", crate::tags::assign),
    ("mobile.tags.create", crate::tags::create),
    ("mobile.tags.delete", crate::tags::delete),
    ("mobile.tags.forMessages", crate::tags::for_messages),
    ("mobile.tags.list", crate::tags::list),
    ("mobile.tags.unassign", crate::tags::unassign),
    ("mobile.tags.update", crate::tags::update),
    ("mobile.tracking.stats", crate::tracking::stats),
    ("mobile.transfer.discard", crate::transfer_export::discard),
    ("mobile.explorer.browse", crate::explorer::browse),
    ("mobile.insights.messages", crate::insights::messages),
    ("mobile.insights.query", crate::insights::query),
    ("mobile.notes.list", crate::notes::list),
    ("mobile.people.contacts.names", crate::contacts::names),
    ("mobile.people.contacts.search", crate::contacts::search),
    ("mobile.people.create", crate::people::create),
    ("mobile.people.delete", crate::people::delete),
    ("mobile.people.exportVcf", crate::people::export_vcf),
    ("mobile.people.get", crate::people::get),
    ("mobile.people.importVcf", crate::people::import_vcf),
    ("mobile.people.journal", crate::people::journal),
    ("mobile.people.list", crate::people::list),
    ("mobile.people.merge", crate::people::merge),
    ("mobile.people.mergePreview", crate::people::merge_preview),
    ("mobile.people.messages", crate::people::messages),
    ("mobile.people.owners", crate::people::owners),
    ("mobile.people.proposals", crate::people::proposals),
    ("mobile.people.review.accept", crate::people::review_accept),
    ("mobile.people.review.dismiss", crate::people::review_dismiss),
    ("mobile.people.review.list", crate::people::review_list),
    ("mobile.people.senders", crate::people::senders),
    ("mobile.people.split", crate::people::split),
    ("mobile.people.stats", crate::people::stats),
    ("mobile.people.undo", crate::people::undo),
    ("mobile.people.update", crate::people::update),
    ("mobile.notes.setDone", crate::notes::set_done),
    ("mobile.export.file", crate::export_file::file),
    ("mobile.fetchRemoteAsset", crate::remote_asset::fetch),
    ("mobile.transfer.applyConfig", crate::settings_code::apply_config),
    ("mobile.transfer.export", crate::transfer_export::export),
    ("mobile.transfer.import", crate::transfer::import),
    ("mobile.transfer.settingsOpen", crate::settings_code::open),
    ("mobile.transfer.settingsQr", crate::settings_code::show),
    ("mobile.unsubscribe.list", crate::unsubscribe::list),
    ("mobile.unsubscribe.run", crate::unsubscribe::run),
    ("mobile.views.counts", crate::views::counts),
    ("mobile.views.delete", crate::views::delete),
    ("mobile.views.evaluate", crate::views::evaluate),
    ("mobile.views.folders", crate::views::folders),
    ("mobile.views.conversations", crate::views::conversations),
    ("mobile.views.holding", crate::views::holding),
    ("mobile.views.keywordDetail", crate::keywords::detail),
    ("mobile.views.keywords", crate::keywords::keywords),
    ("mobile.views.list", crate::views::list),
    ("mobile.views.pickerMembers", crate::views::picker_members),
    ("mobile.views.reorder", crate::views::reorder),
    ("mobile.views.save", crate::views::save),
    ("mobile.views.senders", crate::views::senders),
    ("mobile.views.setHidden", crate::views::set_hidden),
    ("mobile.views.suggestSenders", crate::views::suggest_senders),
    ("mobile.views.suggestTerms", crate::views::suggest_terms),
];

/// Largest perf record accepted, serialized. The real one is a few hundred bytes.
#[cfg(feature = "perf-gate")]
const MAX_PERF_LINE: usize = 64 * 1024;

/// Names of every implemented method, in dispatch-table order.
pub fn methods() -> Vec<&'static str> {
    TABLE.iter().map(|(n, _)| *n).collect()
}

impl Engine {
    pub fn rpc(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        // A journal found by `open` replays from the first call on, if no sink came first.
        self.start_startup_replay();
        match TABLE.iter().find(|(n, _)| *n == method) {
            Some((_, h)) => crate::db::as_tap(|| h(self, params)),
            None => Err(RpcError::Unsupported { method: method.to_string() }),
        }
    }
}

pub(crate) fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    // A missing params object arrives as null; treat it as empty so the error names the field.
    let params = if params.is_null() { json!({}) } else { params };
    serde_json::from_value(params).map_err(|e| RpcError::Invalid(e.to_string()))
}

fn ping(_: &Engine, _: Value) -> Result<Value, RpcError> {
    // `perfGate`: the page enables its test hooks (`?ui=viewer`, the network probe) only then.
    Ok(json!({ "engine": env!("CARGO_PKG_VERSION"), "schema": SCHEMA_VERSION, "perfGate": cfg!(feature = "perf-gate") }))
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Cursor {
    date_ms: i64,
    uid: i64,
    /// The row's account, in the All Inboxes list only: there `(date_ms, uid)` repeats across
    /// accounts, and the account breaks the tie.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account_id: Option<String>,
}

/// A list that spans accounts instead of one folder.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Scope {
    /// Every account's inbox, merged newest first: desktop's All Inboxes.
    AllInboxes,
}

/// `{accountId, folder, cursor: null|{dateMs, uid}, limit}`: the rows strictly after `cursor` in
/// `(date_ms DESC, uid DESC)` order. New mail lands above every cursor, so a page already read
/// never shifts. Unknown fields are refused, so a caller still on the removed Plan 1 `{offset}`
/// form fails instead of reading the first page forever.
///
/// `{scope: "allInboxes", cursor: null|{dateMs, uid, accountId}, limit}` (no account, no folder):
/// every account's inbox as one list in `(date_ms DESC, uid DESC, account_id DESC)` order, each row
/// with its own `accountId` and `folder`. Every account the engine holds is in it, a held or
/// signed-out one's stored mail too (as on desktop); a removed account's rows are gone with it.
///
/// `threads: true` (the page's `threadMode` grouped or expandable): one row per conversation
/// (`threads.rs`), its newest message's, in the same order and paged by that message's cursor;
/// `total` counts conversations. In All Inboxes each inbox's conversations are its own.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CursorPageParams {
    #[serde(default)]
    account_id: Option<String>,
    #[serde(default)]
    folder: Option<String>,
    #[serde(default)]
    scope: Option<Scope>,
    #[serde(default)]
    cursor: Option<Cursor>,
    limit: u64,
    #[serde(default)]
    threads: bool,
    /// All Inboxes only: these accounts' inboxes (a desktop account group's inbox).
    #[serde(default)]
    account_ids: Option<Vec<String>>,
}

/// The list's view of a row: a pending local change (`local_*`) wins over the server's value, and
/// a row deleted locally is not listed, nor is one outside the sync window that a server search
/// stored (it shows in search results, not in the folder).
pub(crate) const LISTED: &str = "account_id = ?1 AND folder = ?2 AND COALESCE(local_deleted, 0) = 0 AND out_of_window_ms IS NULL";
pub(crate) const ROW_COLUMNS: &str = "uid, subject, from_name, from_address, date_ms, snippet,
    COALESCE(local_seen, seen), COALESCE(local_flagged, flagged), has_attachments, to_json, message_id, thread_json, unsub_json";

/// `senderAlert` (`alerts.rs`): `"red"` | `"yellow"` | null, desktop's impersonation check.
/// `messageId`, `inReplyTo` and `references`: the phone's desktop UI threads the list itself.
/// `authenticationResults`: what the list's BIMI logo lookup needs. `listUnsubscribe` and
/// `listUnsubscribePost`: the message's own Unsubscribe, null when the phone could open neither.
pub(crate) fn row_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let from_name = r.get::<_, String>(2)?;
    let from_address = r.get::<_, String>(3)?;
    let ancestry = serde_json::from_str::<Value>(&r.get::<_, String>(11)?).unwrap_or(Value::Null);
    let (list_unsubscribe, list_unsubscribe_post) = crate::unsubscribe::offered(r.get::<_, Option<String>>(12)?.as_deref());
    Ok(json!({
        "messageId": r.get::<_, Option<String>>(10)?.filter(|id| !id.is_empty()),
        "inReplyTo": ancestry.get("inReplyTo").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null),
        "references": ancestry.get("references").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
        // The receiving server's verdict: the list asks for the sender's BIMI logo with it.
        "authenticationResults": ancestry.get("authResults").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null),
        "listUnsubscribe": list_unsubscribe,
        "listUnsubscribePost": list_unsubscribe_post,
        "uid": r.get::<_, i64>(0)?,
        "subject": r.get::<_, String>(1)?,
        "senderAlert": crate::alerts::sender_alert(&from_name, &from_address),
        "fromName": from_name,
        "fromAddress": from_address,
        "dateMs": r.get::<_, i64>(4)?,
        "snippet": r.get::<_, String>(5)?,
        "seen": r.get::<_, i64>(6)? != 0,
        "flagged": r.get::<_, i64>(7)? != 0,
        "hasAttachments": r.get::<_, i64>(8)? != 0,
        "to": recipients(&r.get::<_, String>(9)?),
    }))
}

/// `to_json` as the viewer's header reads it: `[{name, address}]`, empty when it does not read.
fn recipients(to_json: &str) -> Value {
    match serde_json::from_str::<Value>(to_json) {
        Ok(v @ Value::Array(_)) => v,
        _ => Value::Array(Vec::new()),
    }
}

pub(crate) fn count_listed(c: &rusqlite::Connection, account: &str, folder: &str) -> rusqlite::Result<i64> {
    c.query_row(&format!("SELECT count(*) FROM messages WHERE {LISTED}"), (account, folder), |r| r.get(0))
}

/// [`listed_page`] without the rows Hide view mail leaves out: it reads on past them until it has
/// `limit` rows or the folder ends.
fn unhidden_page(
    c: &rusqlite::Connection,
    account: &str,
    folder: &str,
    mut bound: Option<(i64, i64)>,
    limit: i64,
    hidden: Option<&HashSet<i64>>,
) -> rusqlite::Result<Vec<(Cursor, Value)>> {
    let Some(hidden) = hidden.filter(|h| !h.is_empty()) else { return listed_page(c, account, folder, bound, limit) };
    let mut out = Vec::new();
    loop {
        let rows = listed_page(c, account, folder, bound, limit)?;
        let ended = (rows.len() as i64) < limit;
        bound = rows.last().map(|(k, _)| (k.date_ms, k.uid));
        out.extend(rows.into_iter().filter(|(k, _)| !hidden.contains(&k.uid)));
        if ended || out.len() as i64 >= limit {
            out.truncate(limit as usize);
            return Ok(out);
        }
    }
}

/// Up to `limit` listed rows of one folder in `(date_ms DESC, uid DESC)` order, those strictly
/// below `bound` when there is one, each with the cursor that follows it.
fn listed_page(
    c: &rusqlite::Connection,
    account: &str,
    folder: &str,
    bound: Option<(i64, i64)>,
    limit: i64,
) -> rusqlite::Result<Vec<(Cursor, Value)>> {
    let key = |r: &rusqlite::Row<'_>| -> rusqlite::Result<(Cursor, Value)> {
        Ok((Cursor { date_ms: r.get(4)?, uid: r.get(0)?, account_id: None }, row_json(r)?))
    };
    match bound {
        None => {
            let mut st = c.prepare_cached(&format!(
                "SELECT {ROW_COLUMNS} FROM messages WHERE {LISTED} ORDER BY date_ms DESC, uid DESC LIMIT ?3"
            ))?;
            let rows = st.query_map((account, folder, limit), key)?.collect();
            rows
        }
        Some((date_ms, uid)) => {
            let mut st = c.prepare_cached(&format!(
                "SELECT {ROW_COLUMNS} FROM messages WHERE {LISTED} AND (date_ms, uid) < (?3, ?4)
                 ORDER BY date_ms DESC, uid DESC LIMIT ?5"
            ))?;
            let rows = st.query_map((account, folder, date_ms, uid, limit), key)?.collect();
            rows
        }
    }
}

/// The reply for `rows` read with `limit + 1`: the extra row tells whether anything follows, so
/// `nextCursor` is null exactly at the end.
fn page_json(mut rows: Vec<(Cursor, Value)>, limit: i64, total: i64, list_gen: i64) -> Value {
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let next = if more { rows.last().map(|(k, _)| json!(k)) } else { None };
    let rows: Vec<Value> = rows.into_iter().map(|(_, v)| v).collect();
    json!({ "rows": rows, "nextCursor": next, "total": total, "listGen": list_gen })
}

/// `mobile.messages.page` -> `{rows, nextCursor, total, listGen, synced, older}`. `listGen` is read before
/// the rows, so it is never newer than them. `synced` (one folder's page only): a full pass has
/// fetched the folder, so no rows means it is empty, unless `older` (one folder's page only) counts
/// server mail this phone does not list, being older than the account keeps.
fn messages_page(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: CursorPageParams = parse(params)?;
    let limit = p.limit.min(MAX_PAGE) as i64;
    let (account_id, folder) = match (p.scope, p.account_id, p.folder) {
        (Some(Scope::AllInboxes), None, None) => return all_inboxes_page(engine, p.cursor, limit, p.threads, p.account_ids.as_deref()),
        (None, Some(a), Some(f)) => (a, f),
        (Some(_), ..) => return Err(RpcError::Invalid("scope takes no accountId or folder".into())),
        (None, ..) => return Err(RpcError::Invalid("accountId and folder are required".into())),
    };
    let list_gen = engine.shared().list_gen(&account_id, &folder).map_err(|e| RpcError::Internal(e.to_string()))?;
    // Hide view mail (`views.rs` `set_hidden`): this folder's hidden messages, if any.
    let hide = crate::db::lock(&engine.shared().view_hide).clone();
    let hidden = hide.as_ref().and_then(|h| h.get(&(account_id.clone(), folder.clone())));
    engine
        .read(|c| {
            let bound = p.cursor.map(|k| (k.date_ms, k.uid));
            let (total, rows) = if p.threads {
                let f = crate::threads::folder_threads(engine.shared(), c, &account_id, &folder, list_gen)?;
                let gone = hidden.map_or(0, |h| f.threads.iter().filter(|t| t.members.iter().all(|m| h.contains(&m.uid))).count()) as i64;
                (f.threads.len() as i64 - gone, thread_heads(c, &f, &account_id, &folder, bound, limit + 1, hidden)?)
            } else {
                let total = count_listed(c, &account_id, &folder)? - hidden.map_or(0, |h| h.len() as i64);
                (total.max(0), unhidden_page(c, &account_id, &folder, bound, limit + 1, hidden)?)
            };
            // What the server's last pass counted beyond the rows held (the archive's own uids aside,
            // and the older rows a server search stored, which the folder does not list).
            let (synced, older): (bool, i64) = c
                .prepare_cached(
                    "SELECT 1, MAX(0, f.total - (SELECT count(*) FROM messages m WHERE m.account_id = f.account_id AND m.folder = f.path AND m.uid < 3221225472
                                                        AND m.out_of_window_ms IS NULL))
                     FROM folders f WHERE f.account_id = ?1 AND f.path = ?2 AND f.synced_ms IS NOT NULL",
                )?
                .query_row((&account_id, &folder), |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?
                .unwrap_or((false, 0));
            let mut page = page_json(rows, limit, total, list_gen);
            page["synced"] = json!(synced);
            page["older"] = json!(older);
            Ok(page)
        })
        .map_err(|e| RpcError::Internal(e.to_string()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MonthsParams {
    account_id: String,
    folder: String,
    /// Minutes east of UTC (the phone's zone now): a month is the phone's calendar month.
    #[serde(default)]
    tz_offset_minutes: i64,
    #[serde(default)]
    threads: bool,
}

/// `(year, month)` of `ms` at `offset_min` east of UTC (Howard Hinnant's civil_from_days).
pub(crate) fn civil_month(ms: i64, offset_min: i64) -> (i64, i64) {
    let days = (ms + offset_min * 60_000).div_euclid(86_400_000);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FindParams {
    account_id: String,
    message_id: String,
}

/// `mobile.messages.find {accountId, messageId}` -> `{found: [{folder, uid}]}`: where the account's
/// mail on the phone holds a message, by its Message-ID (angle brackets or not).
fn messages_find(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: FindParams = parse(params)?;
    let bare = p.message_id.trim_matches(|c| matches!(c, '<' | '>' | ' '));
    if bare.is_empty() {
        return Ok(json!({ "found": [] }));
    }
    let found: Vec<Value> = engine
        .read(|c| {
            let mut st = c.prepare_cached(
                "SELECT folder, uid FROM messages WHERE account_id = ?1 AND trim(message_id, '<> ') = ?2
                 AND COALESCE(local_deleted, 0) = 0 AND out_of_window_ms IS NULL",
            )?;
            let rows = st.query_map((&p.account_id, bare), |r| Ok(json!({ "folder": r.get::<_, String>(0)?, "uid": r.get::<_, i64>(1)? })))?.collect();
            rows
        })
        .map_err(|e| RpcError::Internal(e.to_string()))?;
    Ok(json!({ "found": found }))
}

/// `mobile.messages.months {accountId, folder, tzOffsetMinutes?, threads?}` -> `{months: [{year,
/// month, count}]}`: desktop's date scrubber histogram, newest month first. `count` is the listed
/// rows the month holds (conversations, by their newest message, with `threads`), so the list's
/// row index of a month's first row is the sum of the counts before it. Hide view mail is not
/// subtracted: the scrubber lands a few rows off at most.
fn messages_months(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: MonthsParams = parse(params)?;
    let list_gen = engine.shared().list_gen(&p.account_id, &p.folder).map_err(|e| RpcError::Internal(e.to_string()))?;
    let dates: Vec<i64> = engine
        .read(|c| {
            if p.threads {
                let f = crate::threads::folder_threads(engine.shared(), c, &p.account_id, &p.folder, list_gen)?;
                return Ok(f.threads.iter().map(|t| t.head().date_ms).collect());
            }
            let mut st = c.prepare_cached(&format!("SELECT date_ms FROM messages WHERE {LISTED} ORDER BY date_ms DESC"))?;
            let rows = st.query_map((&p.account_id, &p.folder), |r| r.get(0))?.collect();
            rows
        })
        .map_err(|e| RpcError::Internal(e.to_string()))?;
    let mut months: Vec<(i64, i64, u64)> = Vec::new();
    let mut sorted = dates;
    sorted.sort_unstable_by(|a, b| b.cmp(a));
    for d in sorted {
        let (y, m) = civil_month(d, p.tz_offset_minutes);
        match months.last_mut() {
            Some(last) if last.0 == y && last.1 == m => last.2 += 1,
            _ => months.push((y, m, 1)),
        }
    }
    let months: Vec<Value> = months.into_iter().map(|(year, month, count)| json!({ "year": year, "month": month, "count": count })).collect();
    Ok(json!({ "months": months }))
}

/// [`crate::threads::heads_page`] with the list's cursors.
fn thread_heads(
    c: &rusqlite::Connection,
    f: &crate::threads::Folder,
    account: &str,
    folder: &str,
    bound: Option<(i64, i64)>,
    limit: i64,
    hidden: Option<&HashSet<i64>>,
) -> rusqlite::Result<Vec<(Cursor, Value)>> {
    // Hide view mail: a conversation goes once every message of it is hidden.
    let skip = |t: &crate::threads::Thread| hidden.is_some_and(|h| t.members.iter().all(|m| h.contains(&m.uid)));
    Ok(crate::threads::heads_page(c, f, account, folder, bound, limit, &skip)?
        .into_iter()
        .map(|((date_ms, uid), row)| (Cursor { date_ms, uid, account_id: None }, row))
        .collect())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThreadParams {
    account_id: String,
    folder: String,
    uid: i64,
    #[serde(default)]
    order: Option<String>,
}

/// `mobile.messages.thread {accountId, folder, uid, order?: "oldest-first"|"newest-first"}` ->
/// `{rows, threadId}`: the listed messages of the conversation that holds `uid` (`threads.rs`),
/// oldest first unless `order` says newest first, each a list row with its `accountId` and
/// `folder`. `rows` is empty and `threadId` null when `uid` is not listed (gone meanwhile).
fn messages_thread(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ThreadParams = parse(params)?;
    let newest_first = match p.order.as_deref() {
        None | Some("oldest-first") => false,
        Some("newest-first") => true,
        Some(_) => return Err(RpcError::Invalid("order is \"oldest-first\" or \"newest-first\"".into())),
    };
    let list_gen = engine.shared().list_gen(&p.account_id, &p.folder).map_err(|e| RpcError::Internal(e.to_string()))?;
    engine
        .read(|c| {
            let f = crate::threads::folder_threads(engine.shared(), c, &p.account_id, &p.folder, list_gen)?;
            let Some(t) = f.of_uid(p.uid) else { return Ok(json!({ "rows": [], "threadId": null })) };
            let mut rows = Vec::with_capacity(t.members.len());
            let members: Box<dyn Iterator<Item = &crate::threads::Member>> =
                if newest_first { Box::new(t.members.iter().rev()) } else { Box::new(t.members.iter()) };
            for m in members {
                if let Some(mut row) = crate::threads::row_of(c, &p.account_id, &p.folder, m.uid)? {
                    if let Some(o) = row.as_object_mut() {
                        o.insert("accountId".into(), json!(p.account_id));
                        o.insert("folder".into(), json!(p.folder));
                    }
                    rows.push(row);
                }
            }
            Ok(json!({ "rows": rows, "threadId": t.id }))
        })
        .map_err(|e| RpcError::Internal(e.to_string()))
}

/// The All Inboxes page: each account's inbox read through its own index (at most `limit + 1`
/// rows each, after the cursor), then merged. `total` and `listGen` are sums over the inboxes; the
/// sum moves whenever one inbox's generation does. `listGens` names each inbox's own.
fn all_inboxes_page(engine: &Engine, cursor: Option<Cursor>, limit: i64, threads: bool, only: Option<&[String]>) -> Result<Value, RpcError> {
    let internal = |e: String| RpcError::Internal(e);
    // Each account's inbox as sync stores it (`INBOX`, any case). An account with no folder row
    // yet has no mail either; it is named the way sync will name it.
    let inboxes: Vec<(String, String)> = engine
        .read(|c| {
            // A hidden account's inbox is left out (`acct.<id>.hidden`).
            let mut st = c.prepare_cached(&format!(
                "SELECT a.id, COALESCE(
                   (SELECT f.path FROM folders f WHERE f.account_id = a.id AND f.path = 'INBOX' COLLATE NOCASE),
                   'INBOX')
                 FROM accounts a WHERE NOT {} ORDER BY a.id",
                crate::account_settings::HIDDEN_SQL.replace("{account}", "a.id")
            ))?;
            let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect();
            rows
        })
        .map_err(|e| internal(e.to_string()))?;
    // A group's inbox: only its accounts.
    let inboxes: Vec<(String, String)> = match only {
        Some(ids) => inboxes.into_iter().filter(|(a, _)| ids.iter().any(|id| id == a)).collect(),
        None => inboxes,
    };
    // Each inbox's own generation too (`listGens`): an inbox's `mobile.folder.changed` names one,
    // so the page can tell an event it already holds from a newer one.
    let mut list_gen = 0_i64;
    let mut list_gens = serde_json::Map::new();
    for (account, folder) in &inboxes {
        let gen = engine.shared().list_gen(account, folder).map_err(|e| internal(e.to_string()))?;
        list_gen += gen;
        list_gens.insert(account.clone(), json!(gen));
    }
    // Hide view mail (`views.rs` `set_hidden`): each inbox leaves its hidden messages out, as a
    // single folder's page does.
    let hide = crate::db::lock(&engine.shared().view_hide).clone();
    engine
        .read(|c| {
            let mut total = 0;
            let mut rows = Vec::new();
            for (account, folder) in &inboxes {
                let hidden = hide.as_ref().and_then(|h| h.get(&(account.clone(), folder.clone())));
                // Strictly after `(d, u, a)` in (date, uid, account) DESC order: for an account
                // below `a` the row `(d, u)` itself still follows; for any other, only what is below.
                let bound = cursor.as_ref().map(|k| match &k.account_id {
                    Some(a) if account.as_str() < a.as_str() => (k.date_ms, k.uid.saturating_add(1)),
                    _ => (k.date_ms, k.uid),
                });
                let page = if threads {
                    let gen = list_gens.get(account).and_then(Value::as_i64).unwrap_or(0);
                    let f = crate::threads::folder_threads(engine.shared(), c, account, folder, gen)?;
                    let gone = hidden.map_or(0, |h| f.threads.iter().filter(|t| t.members.iter().all(|m| h.contains(&m.uid))).count()) as i64;
                    total += f.threads.len() as i64 - gone;
                    thread_heads(c, &f, account, folder, bound, limit + 1, hidden)?
                } else {
                    total += (count_listed(c, account, folder)? - hidden.map_or(0, |h| h.len() as i64)).max(0);
                    unhidden_page(c, account, folder, bound, limit + 1, hidden)?
                };
                for (mut key, mut row) in page {
                    key.account_id = Some(account.clone());
                    if let Some(o) = row.as_object_mut() {
                        o.insert("accountId".into(), json!(account));
                        o.insert("folder".into(), json!(folder));
                    }
                    rows.push((key, row));
                }
            }
            rows.sort_by(|(x, _), (y, _)| {
                (y.date_ms, y.uid, y.account_id.as_deref()).cmp(&(x.date_ms, x.uid, x.account_id.as_deref()))
            });
            rows.truncate(limit as usize + 1);
            let mut page = page_json(rows, limit, total, list_gen);
            page["listGens"] = Value::Object(list_gens.clone());
            Ok(page)
        })
        .map_err(|e| internal(e.to_string()))
}

/// Logs the in-app perf probe's result as exactly one `MV_MOBILE {"perf":<object>}` line, the line
/// the gate script reads. Compact JSON escapes every control character inside a string, so no
/// field can start a second line.
#[cfg(feature = "perf-gate")]
fn perf_report(engine: &Engine, params: Value) -> Result<Value, RpcError> {
    if !params.is_object() {
        return Err(RpcError::Invalid("perf report must be an object".into()));
    }
    let body = serde_json::to_string(&json!({ "perf": params })).map_err(|e| RpcError::Internal(e.to_string()))?;
    if body.len() > MAX_PERF_LINE {
        return Err(RpcError::Invalid(format!("perf report is {} bytes, limit {MAX_PERF_LINE}", body.len())));
    }
    debug_assert!(!body.contains('\n') && !body.contains('\r'));
    engine.log(&format!("MV_MOBILE {body}"));
    Ok(json!({ "logged": true }))
}

#[cfg(feature = "perf-gate")]
#[derive(Deserialize)]
struct ProbeParams {
    host: String,
    port: u16,
}

/// DNS and a certificate-validating TLS handshake to `{host, port}` through core's TLS seam:
/// `{ dns, tls, error }`. Proves the device's network and trust store, nothing more.
#[cfg(feature = "perf-gate")]
fn debug_probe(_: &Engine, params: Value) -> Result<Value, RpcError> {
    let p: ProbeParams = parse(params)?;
    serde_json::to_value(crate::net::probe(&p.host, p.port)).map_err(|e| RpcError::Internal(e.to_string()))
}

/// Set, read back and delete a dummy entry in the platform secret store; booleans only.
#[cfg(feature = "perf-gate")]
fn debug_secrets_round_trip(engine: &Engine, _: Value) -> Result<Value, RpcError> {
    Ok(crate::secrets::round_trip(engine.secrets()))
}

#[cfg(all(test, not(feature = "perf-gate")))]
mod tests {
    use super::*;

    #[test]
    fn perf_gate_methods_are_unsupported_without_perf_gate() {
        let tmp = std::env::temp_dir().join(format!("mv-engine-noperf-{}", std::process::id()));
        let e = Engine::open(&tmp, &tmp.join("cache"), std::sync::Arc::new(crate::MemorySecrets::default())).unwrap();
        let err = e.rpc("mobile.perf.report", json!({ "rows": 1 })).unwrap_err();
        assert_eq!(err, RpcError::Unsupported { method: "mobile.perf.report".into() });
        assert!(!methods().contains(&"mobile.perf.report"));
        for m in ["mobile.debug.probe", "mobile.debug.secretsRoundTrip"] {
            assert_eq!(e.rpc(m, json!({})).unwrap_err(), RpcError::Unsupported { method: m.into() });
        }
        drop(e);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
