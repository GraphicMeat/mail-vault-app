// @vitest-environment jsdom
// (SettingsPage.jsx pulls in stores that touch `window` at module load time,
// so this needs jsdom even though the guard itself only reads files with fs.)
//
// Guard against settings search rotting: every setting label rendered by a
// component under src/components/settings must be findable through
// settingSearchGroups in SettingsPage.jsx (or explicitly allowlisted here as
// not a real, independently-searchable setting). This is how the "Software
// updates" row in BehaviorSettings went missing from search in the first
// place — nothing forced someone adding a setting to also index it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { allTabs, settingSearchGroups } from '../../SettingsPage';
import '../../../services/workflows/bindStoreActions';

const settingsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// How a setting's accessible name shows up in this codebase: a component's
// `label`/`aria-label` prop (ToggleSwitch, SettingRow, inputs/selects), a
// plain <label> element wrapping a translated string directly, or a section
// <h4>/<h3> heading (optionally preceded by an icon element) that introduces
// one. Whitespace/self-closing tags (icons) are allowed between the opening
// tag and the {t(...)} call so a multi-line heading like
//   <h4><Download .../>\n  {t('settings.behavior.updateTrackTitle')}</h4>
// still matches — a same-line-only pattern is exactly what let that key (and
// its sibling updateTrackLabel) go unindexed.
const LABEL_PATTERNS = [
  /aria-label=\{t\('([^']+)'\)\}/g,
  /\blabel=\{t\('([^']+)'\)\}/g,
  /<label\b[^>]*>(?:\s|<[^>]*\/>)*\{t\('([^']+)'\)\}/g,
  /<h[34]\b[^>]*>(?:\s|<[^>]*\/>)*\{t\('([^']+)'\)\}/g,
];

// Matched keys that are NOT independently-searchable settings: dialog/section
// headings whose content is already covered by the child settings that
// follow them, duplicate labels for a control already indexed under a
// different key, and incidental chrome (reorder buttons, placeholders,
// decorative list icons). Each has a one-word-ish reason.
const ALLOWLIST = new Set([
  // upsell / explainer / empty-state / error headings — not settings
  'settings.ai.aiFeaturesRequirePremium', 'settings.ai.howEmailCleanupWorks',
  'settings.cleanup.classifyingEmails', 'settings.cleanup.emailCleanupPremiumFeature', 'settings.cleanup.noClassificationsYet',
  // rows of the migration's summary
  'settings.migration.source', 'settings.migration.destination',
  'settings.timeCapsule.howTimeCapsuleWorks', 'settings.timeCapsule.timeCapsuleRequiresPremium',
  'settings.tracking.beforeAfter', 'settings.tracking.mail', 'settings.tracking.trackerBlockingPremiumFeature',
  'settings.tracking.whatOnePixelTellsSender', 'settings.tracking.whatTrackingPixelLooksLike',
  'settings.billing.earlyBirdFamilyPricing', 'settings.billing.plansCouldNotLoaded', 'settings.billing.whatSIncluded',
  // the plan picker's accessible name, not a setting
  'onboarding.ctaPlans',
  // the Custom palette editor's tools, found through the palette row ('settings.colors.palette')
  'settings.colors.startFrom', 'settings.colors.pasteTitle',
  // there only on a Mac that can run the Blood interface
  'settings.blood.title',
  // there only once an issuer is trusted, found through 'smime.title'
  'smime.stopTrusting',
  // the account list's column resize handle, not a setting
  'settings.accounts.resizeAccountList',
  // the emailed sign-in code's field, a step of Sign in to Premium, not a setting
  'settings.billing.code',
  // the migration wizard's step names
  'settings.migration.source', 'settings.migration.destination',
  'settings.migration.reviewMigration', 'settings.migration.selectAll', 'common.premiumFeature',
  'settings.security.howWorks', 'sidebar.connectionProblem', 'common.noAccountsConfigured',
  // section headings already covered by their child settings / sectionKey
  'settings.accounts.accountSettings', 'settings.accounts.authentication', 'settings.appearance.dateAndTime',
  'settings.accounts.groupExisting', // options inside the indexed Group setting
  // the Groups page's own parts, found as the page (settings.groups.tabGroups)
  'settings.groups.name', 'settings.groups.noGroup', 'settings.groups.editGroup', 'settings.groups.moveTo',
  // the emoji picker's own controls, found as settings.groups.changeIcon
  'settings.groups.emojiPlaceholder', 'settings.groups.closePicker', 'settings.groups.commonEmoji',
  'settings.appearance.readingAndConversations', 'settings.colors.title', 'workspace.title',
  'settings.behavior.deleting', 'settings.behavior.emailSync', 'settings.behavior.markRead', 'settings.behavior.sending',
  'settings.timeCapsule.automaticSnapshots',
  // headings the audit could not see while they were hardcoded: Auto-Cleanup is found via
  // storage.addCleanupRule, the other two via the settings listed right under them
  'settings.storage.autoCleanupHeading', 'settings.backup.config.scopeStorageHeading',
  'settings.backup.restore.mboxImportExportHeading',
  'settings.backup.restore.mailImportHeading', // found as settings.backup.restore.importOutlookThunderbird
  'settings.backup.questions.title', // help texts, found as settings.backup.schedule.automaticBackup
  'settings.backup.status.about', // the help button of the counts, beside every account
  'settings.migration.selectDestinationAccount', 'settings.migration.selectFoldersMigrate',
  'settings.language.title', 'settings.logs.applicationLogs', 'settings.templates.emailTemplates',
  // duplicate labels for a setting already indexed under a different key
  'settings.accounts.signatureContent', 'settings.accounts.newPassword', 'settings.accounts.sentFolder2',
  'email.original.attachments', 'account.emailAddress', 'common.premium', 'settings.billing.monthly', 'settings.billing.yearly',
  'settings.behavior.afterDeleting', 'notifyPolicy.allowlist.placeholder', 'settings.sendAs.sendTest',
  'settings.storage.account', 'settings.storage.action', 'settings.storage.olderThan',
  'settings.accounts.aliases.addName', // the add-alias row's optional name, found as settings.accounts.aliases.addAddress
  // generic reused strings, too generic to be a distinguishing search result
  'settings.appearance.custom', 'common.from', 'common.rangeFrom', 'common.folder', 'workspace.selectMessage',
  'premium.list.included', 'premium.list.locked', 'premium.list.title',
  'settings.accounts.preferences', // SettingsTabs group aria-label, not a setting
  'settings.accounts.accounts', // the account list's own name (a list that does not reorder), not a setting
  'unsubscribe.scope', // the Unsubscribe list's account filter, not a setting
  'autoTag.newTagPlaceholder', 'autoTag.resultHeading',
  'fields.moveUp', 'fields.moveDown', 'fields.newOption', 'fields.optionColor',
  'settings.searchIndex.indexing', // progress status text, not a setting
  'settings.storage.localStorageUsage', // a usage readout (StorageUsageRow's label), not a setting
  'settings.transfer.password', // the export file's password field, found as settings.transfer.title
  // the font picker's own search box, provider and category tabs, and preview buttons, and the signature editor's Rendered/Code switch: controls inside a setting already indexed, not settings
  'fonts.picker.search', 'fonts.picker.categories', 'fonts.picker.provider', 'fonts.picker.previewFamily',
  'settings.accounts.signatureSourceLabel', 'settings.accounts.signatureView',
  // choices for one MBOX import in its options dialog, not settings
  'settings.backup.restore.mboxAccount', 'settings.backup.restore.mboxUseLabels',
  // and for one Outlook or Thunderbird import in its dialog
  'mailImport.account', 'mailImport.fallback',
  'settings.storage.hoarderOrBackup', // info-popover trigger explaining the download modes, not a setting
  // page chrome, not settings
  'settingsPage.close', 'settingsPage.restore',
  // already indexed via a top-level tab's own labelKey (also reused as an in-page heading)
  'settings.tab.security', 'settings.tab.backup', 'shortcuts.keyboardShortcuts', 'settings.behavior.search',
  // duplicate heading text for the shortcuts section, already covered by the
  // shortcuts.keyboardShortcuts sectionKey and the enableKeyboardShortcuts entry
  'settings.shortcuts.keyboardShortcuts',
  // the view editor's fields and its preview heading (views/ViewEditorView.jsx,
  // ViewPreviewView.jsx, shared with the phone since it moved out of
  // components/ViewEditor.jsx): they describe one saved view, not the app; the
  // Views page itself is indexed (views.section, views.new, views.showTimeline)
  'views.name', 'views.icon', 'views.senderRules.clearKeptOut', 'views.filter.within', 'common.rangeTo',
  'views.filter.accounts', 'views.filter.group', 'views.filter.sort', 'views.filter.direction', 'views.filter.op',
  'views.filter.query', 'views.filter.sender', 'views.filter.recipient', 'views.filter.notRecipient', 'views.filter.tags', 'views.preview.title',
]);

function labelKeysIn(file) {
  const src = fs.readFileSync(path.join(settingsDir, file), 'utf8');
  const keys = new Set();
  for (const re of LABEL_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src))) keys.add(m[1]);
  }
  return keys;
}

const indexed = new Set([
  ...allTabs.map(tab => tab.labelKey),
  ...settingSearchGroups.flatMap(group => [group.sectionKey, ...group.settings.map(([labelKey]) => labelKey)]),
].filter(Boolean));

// The views (settings/views/, shared with the phone) render the labels now; scan them too.
const viewsDir = path.join(settingsDir, 'views');
const files = [
  ...fs.readdirSync(settingsDir).filter(f => f.endsWith('.jsx')),
  ...(fs.existsSync(viewsDir) ? fs.readdirSync(viewsDir).filter(f => f.endsWith('.jsx')).map(f => `views/${f}`) : []),
];

describe('settings search coverage', () => {
  for (const file of files) {
    it(`indexes every setting label rendered by ${file}`, () => {
      const missing = [...labelKeysIn(file)].filter(key => !indexed.has(key) && !ALLOWLIST.has(key));
      expect(missing,
        `${file} renders label(s) not findable by settings search. Add each to settingSearchGroups in ` +
        `SettingsPage.jsx, or to the ALLOWLIST above with a reason if it isn't a real, independently-searchable ` +
        `setting: ${missing.join(', ')}`
      ).toEqual([]);
    });
  }
});
