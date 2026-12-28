import featureIndex from './audit/Features.csv?raw';
import settingIndex from './audit/Settings.csv?raw';
import { MOBILE_LABELS } from '../../src/components/settings/settingsManifest';
import { mobileReason } from './mobileComparison.js';

// Read the review's quoted CSV without shipping the before-fix conclusions.
function rows(csv) {
  const values = [];
  let fields = [],
    field = '',
    quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (c === '"') {
      if (quoted && csv[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (c === ',' || c === '\n')) {
      fields.push(field);
      field = '';
      if (c === '\n') {
        values.push(fields);
        fields = [];
      }
    } else if (c !== '\r') field += c;
  }
  if (field || fields.length) values.push([...fields, field]);
  return values.slice(1).filter((row) => row.length > 2);
}
const route = {
  list: 'thread=none',
  reader: 'thread=launch',
  long: 'thread=brand-refresh',
  search: 'panel=search',
  dates: 'panel=dates',
  media: 'profile=media&thread=media',
  filters: 'panel=filters',
  compose: 'action=compose',
  delay: 'profile=delay&action=compose',
  aliases: 'settings=accounts&section=aliases',
  groups: 'settings=accounts&section=groups',
  swipe: 'settings=mail-preferences&section=behavior',
  actions: 'settings=appearance&section=quick-actions',
  sidebar: 'settings=appearance&section=sidebar',
  fields: 'settings=mail-preferences&section=fields',
  setup: 'test=setup&profile=empty',
  queue: 'test=queue',
  schedule: 'test=schedule',
  system: 'test=system',
  files: 'test=files',
  restore: 'test=restore',
  tour: 'onboarding=1&profile=regular',
  free: 'settings=billing&profile=free',
  devices: 'test=transfer',
  expiry: 'test=plans',
  permissions: 'test=permissions',
  contacts: 'page=contacts',
  notes: 'page=notes',
  insights: 'page=insights',
  shortcuts: 'action=shortcuts',
  alerts: 'test=alerts',
  ai: 'test=ai',
  security: 'settings=security',
  languages: 'settings=mail-preferences&section=language',
  appearance: 'settings=appearance&section=colors',
  regular: 'profile=regular&settings=appearance&tier=regular',
  text: 'settings=appearance&section=text',
  index: 'settings=storage',
  import: 'test=import',
  offline: 'test=offline',
  archive: 'test=archive',
  basic: 'profile=regular&panel=search',
};
const go = (key) => route[key] || (key.includes('=') ? key : 'settings=' + key);
const featureKeys = [
  'list',
  'long',
  'reader',
  'profile=media&thread=external',
  'reader',
  'profile=media&thread=locked',
  'security',
  'reader',
  'list',
  'test=code',
  'reader',
  'compose',
  'ai',
  'schedule',
  'reader',
  'queue',
  'delay',
  'search',
  'search',
  'search',
  'fields',
  'reader',
  'views',
  'actions',
  'swipe',
  'dates',
  'reader',
  'unsubscribe',
  'filters',
  'groups',
  'setup',
  'offline',
  'tour',
  'expiry',
  'appearance',
  'devices',
  'settings=appearance&section=message-list',
  'reader',
  'sidebar',
  'compose',
  'compose',
  'help',
  'setup',
  'contacts',
  'insights',
  'filters',
  'notes',
  'list',
  'reader',
  'swipe',
  'time-capsule',
  'shortcuts',
  'list',
  'views',
  'filters',
  'sidebar',
  'media',
  'alerts',
  'profile=free&action=offer&thread=none',
  'action=lesson&thread=none',
  'settings=accounts&section=profile',
  'settings=accounts&section=connection',
  'onboarding=1&profile=empty',
  'restore',
  'import',
  'index',
  'permissions',
  'system',
  'test=renderer',
  'settings=accounts&section=devices&label=settings.copySettings.title',
];
const tasks = [
  'Compare totals with filters on and off. Scroll through years.',
  'Expand the ten-message conversation. Select one email, the current folder, then the full thread.',
  'Read the first message. Open it separately from More and return.',
  'Try the external image controls, reload, and compare the inline color sample.',
  'Use the PDF controls, then try Files & sharing in Simulations.',
  'Compare locked and readable samples in Files and sharing. See Encryption for fictional key metadata.',
  'Review confirmation and warning preferences. Open a flagged link in a sample email.',
  'Open the sender details and inspect correspondence.',
  'Look at Family for sender, reply-to and link warnings.',
  'Copy a fictional sign-in code and dismiss it.',
  'Use a suggestion in the reader, then dismiss it.',
  'Add recipients, format text and save a draft. Try Reply and Forward from a thread.',
  'Try consent, failure and inserting a sample rewrite.',
  'Advance the clock, then try Edit, Send now or Retry in Scheduled.',
  'Set a follow-up when sending. Inspect reminders in a second account.',
  'Queue, fail, retry or return a message to drafts.',
  'Send to a fictional address. Undo within ten seconds, then try again.',
  'Try recent history, tags and compound search.',
  'Save a search for Proofs. Reopen the view and compare matching emails.',
  'Choose Proofs. Add or remove a tag in the reader, then repeat.',
  'Add a field, edit its choices and assign a value to mail.',
  'Keep a message from its actions and reopen it from the dock.',
  'Open directly. Reorder, edit and test account scope.',
  'Change the action order. Reopen a message and try the wheel.',
  'Configure both directions and swipe in the list.',
  'Pick a year or date range and compare the review count.',
  'Choose Move and verify the destination and remaining copies.',
  'Review history, block and undo with sample subscriptions.',
  'Change the list mode to Chat. Return to the same conversation.',
  'Assign groups, fold accounts and expand folder trees.',
  'Start with no accounts and test provider sign-in.',
  'Try a partial mixed-account operation offline, then retry.',
  'Walk through onboarding and language. Reset this profile to repeat.',
  'Check access before and after restoring or switching devices.',
  'Compare Regular and Advanced navigation. Use the Settings tab of the test center for every label.',
  'Compare a valid, expired or declined transfer.',
  'Change sender marks and avatars. Review the list in both themes.',
  'Snooze one email and reopen the reminder.',
  'Open the folder tree and try a folder action.',
  'Use formatting and the slash menu. Save and reopen.',
  'Start a recipient name, choose a contact and add a second recipient.',
  'Open help and prepare a sample report. External submission stays off.',
  'Choose Outlook. Try a canceled handoff and recovery.',
  'Create, merge and edit a fictional contact.',
  'Change metric, time range and account.',
  'Try Explorer and change the grouping.',
  'Create and reopen a note.',
  'Start Focus session from the sidebar, then stop it.',
  'Use Export on a single email. Compare PDF, image and source options.',
  'Toggle privacy and inspect list and reader.',
  'Select a date and a stored snapshot.',
  'Try keys in the inbox and while editing.',
  'Scroll the list and move between years.',
  'Create a view with a keyword and a field.',
  'Change which views hide mail and compare inbox counts.',
  'Change density, footer and folder controls.',
  'Open original source. Check punctuation, Unicode and image behavior.',
  'Preview a new message with and without permission.',
  'Compare the free profile and Premium.',
  'Open the new lesson and try the setup quiz. Daily tips must be on.',
  'Edit the signature and adjust an image.',
  'Inspect account connection and the Outlook option.',
  'Try pausing and resuming the first-use tour.',
  'Run verification with an interrupted drive. Also try Backup in Settings.',
  'Choose a sample format, import, repeat and skip duplicates.',
  'Start the search index and observe its status.',
  'Deny access and try again. Check Portable on desktop.',
  'Compare desktop builds, tray, close and update states.',
  'Compare the browser fallback with the native-only renderer checklist.',
  'Show a code, then scan the sample one with the password demo-transfer and choose what to copy.',
];
export const features = rows(featureIndex).map(([id, title, , , , key], i) => ({
  key,
  id: 'M' + id,
  title,
  action:
    globalThis.__MV_PHONE__ && id === '60'
      ? 'settings=help&label=settings.lessons.title'
      : globalThis.__MV_PHONE__ && id === '51'
        ? 'test=restore&action=snapshot'
        : globalThis.__MV_PHONE__ && id === '66'
          ? 'settings=storage&section=search-index&label=settings.searchIndex.rebuild'
          : go(featureKeys[i]),
  detail:
    globalThis.__MV_PHONE__ && id === '60'
      ? 'Try an onboarding lesson and check your progress in Help.'
      : tasks[i],
}));
export const settings = rows(settingIndex).map(
  ([id, page, section, title, tier, , , , , , phone, , key, , target]) => ({
    id: 'S' + id,
    key,
    title,
    action: target.slice(1) + '&label=' + encodeURIComponent(globalThis.__MV_PHONE__ ? MOBILE_LABELS[key] || key : key),
    context: [page, section].filter(Boolean).join(' › '),
    detail:
      tier +
      ' · ' +
      (phone === 'Listed for phone'
        ? 'Listed on mobile'
        : phone === 'Excluded'
          ? 'Desktop only in the phone index'
          : 'Limited on mobile'),
  }),
);
const cases = [
  [
    'Filtered conversation',
    'filters',
    'Enable With attachments. Compare the first thread’s checkbox with Select shown. Only the matching message should be selected.',
  ],
  [
    'Selection after filtering',
    'list',
    'Select mail, change the filter, then review. Hidden emails must leave the selection.',
  ],
  [
    'Delete with keys or touch',
    'reader',
    'Compare Delete in the toolbar, keyboard and swipe. Check confirmation and the target count.',
  ],
  [
    'Keyboard within results',
    'search',
    'Search for Ana, then use arrows, J and K. The reader must stay within the results.',
  ],
  [
    'Saved tag search',
    'search',
    'Select Proofs, save a view, reopen it and compare both message identities.',
  ],
  [
    'Reader on current source',
    'reader',
    'Check neutral dark text and background. Switch individual mail to light and back.',
  ],
  ['Cancel and Escape', 'reader', 'Begin deleting, cancel, then repeat with Escape. Compare the selection.'],
  [
    'Folder or full thread',
    'long',
    'Review folder names, recipients and the complete list before an action.',
  ],
  [
    'Partially loaded list',
    'panel=dates&loaded=36',
    'Compare loaded, shown and mailbox totals. Load all and compare again.',
  ],
  ['Filter consistency', 'filters', 'Combine a search and a quick filter. Remove one, clear all and reopen.'],
  ['Hide by view', 'filters', 'Exclude a view from hiding. Close the sheet and revisit that view.'],
  ['Views on direct open', 'views', 'Reload this settings page and change the order.'],
  ['Jobs and storage format', 'daemon', 'Retry pending work. In Storage start, pause and resume conversion.'],
  [
    'Keys and network',
    'encryption',
    'Inspect key states, then open Network Activity for retention and retry.',
  ],
  ['Fields and Auto Tags', 'fields', 'Create a field, assign it, preview an Auto Tag and undo it.'],
  ['Pending and scheduled work', 'schedule', 'Fail a scheduled send. Retry in Scheduled and inspect Sent.'],
  ['Mobile availability', 'backup', 'Compare a mobile desktop-only notice with the desktop controls.'],
  [
    'Phone defaults',
    'profile=regular&thread=launch',
    'Use a fresh profile. Compare one-tap delete on mobile with desktop confirmation. Deleting everywhere always asks.',
  ],
  [
    'Phone sheets and media',
    'media',
    'Inspect the UTF-8 source, inline sample, menus, refresh and rotation.',
  ],
  [
    'Separate reader',
    'reader',
    'Use Open in the reader. Try the in-page window, Settings maximize and floating compose.',
  ],
  [
    'Profile differences',
    'regular',
    'Compare Regular with the migrated and Studio profiles. Change a preference, reload, then reset.',
  ],
  ['First search', 'basic', 'Try the starter filters, save a query, reuse and clear the history.'],
  [
    'Reader colors',
    'appearance',
    'Compare the neutral default, custom email colors, sender formatting and light override.',
  ],
  [
    'Language and focus',
    'languages',
    'Switch language, enlarge the text and check dialog focus, Escape and keyboard navigation.',
  ],
  [
    'New account and access',
    'setup',
    'Cancel and retry sign-in, then compare Free, expired and device-limit access.',
  ],
  [
    'Interrupted operations',
    'archive',
    'Interrupt a copy. Verify before deleting. Compare with recovery and duplicate imports.',
  ],
  [
    'Delivery and OS features',
    'queue',
    'Queue, retry and undo delivery. Try notifications, AI, updates and file sharing in Simulations.',
  ],
  [
    'Light inbox and sidebar',
    'theme=light&palette=stone',
    'Compare unread, read and selected messages on the white list. Collapse the sidebar and check folders, Scheduled, account marks and badges.',
  ],
  [
    'Duo reader and navigation',
    'thread=launch&theme=dark',
    'On Duo open, expand the email and restore the list with the diagonal arrows. Fold the screen, return to the same list, open Folders and try Compose on the right.',
  ],
  [
    'Individual replies and moves',
    'thread=launch',
    'Reply to Nell, discard the draft, then move one message to Archive. Undo it. Check the recipients and the unchanged copies. Duo offers these actions on the right.',
  ],
  [
    'Recent searches and tags',
    'panel=search',
    'Choose Copenhagen from Recent searches, edit the query and run it. Clear the query, choose Proofs under Tags, then remove its chip to broaden the results.',
  ],
  [
    'Calendar search',
    'panel=search&picker=date',
    'Choose a start and end day, change months and run the search. Compare both ends of the range with the dates of the matching messages.',
  ],
  [
    'Sound and inbox delivery',
    'settings=mail-preferences&section=notifications',
    'Preview two sounds, choose one and enable notifications. Use Sample delivery in the device menu to try allowed and denied alerts. Both should add a message to the inbox.',
  ],
];
export const checks = cases.map(([title, key, detail], i) => ({
  title,
  action: go(key),
  detail,
  id: 'F' + String(i + 1).padStart(2, '0'),
}));

// A setting can live inside an editor or be conditional. Give the user
// the last step after the app lands on its containing section.
const mobileTasks = {
  37: 'Open Settings from Default email app. The phone system makes the choice; the preview only records the request.',
  62: 'Turn on Daily tips. Open the inbox, try the next lesson or dismiss the tip for today.',
  114: 'Use the Premium profile. Turn attachment indexing on, then search Offline for “marigold” with image recognition off and on.',
  116: 'Change the mailbox limit from one to five. Compare batch counts after an All Inboxes search.',
  117: 'Compare all four modes. Check local copies and Offline results before and after each change.',
  123: 'Clear offline mail, then download it again. Removing all accounts is separate and requires confirmation.',
  136: 'Choose a mobile lesson, try its exercise and reopen Help to see saved progress.',
  137: 'Cancel the restart first. Confirm it the second time and check that progress resets and preferences stay saved.',
  105: 'Use the sample scanner and complete the transfer. Reopen Accounts to find the imported account.',
  112: 'Switch body indexing off. Choose Offline in search and look for “warmer”. Compare with Server.',
  113: 'Use the Premium sample profile. Try “cobblestone” in Offline search with attachment indexing on and off.',
  115: 'Rebuild the offline index. Watch progress until the message count returns.',
  118: 'Choose a different time range for one account. Download now and check the number of offline messages.',
};
const context = {
  10: 'Use the Linux menu bar preview. Toggle it in Window.',
  15: 'Enable progress in the sidebar first, then change its position.',
  32: 'Pick Message rows in Quick actions and reorder actions.',
  33: 'Pick Selection bar in Quick actions. Set a limit and select multiple messages.',
  34: 'Pick Email reader in Quick actions. Inspect the result in a thread.',
  38: 'Use the Windows or Linux profile. Compare close and quit.',
  48: 'Select a next or previous email after deletion first.',
  78: 'Expand one account to change its quiet hours. Compare two arrival times.',
  87: 'Open Groups and create a group to assign an account.',
  89: 'Edit an existing group and choose its icon.',
  96: 'Choose a Google account or use the Gmail provider in Account setup.',
  97: 'Choose Microsoft 365 in Account setup to compare Graph and IMAP.',
  109: 'Open an existing view and choose a time-based grouping.',
  110: 'Open a pending job, inspect its messages, then retry.',
  111: 'Request approval and compare refusing with enabling background startup.',
  120: 'Open the storage cleanup controls. Try a sample rule before running it.',
  122: 'Start conversion, pause, resume and inspect retained files.',
  131: 'Use a sample key. Removal applies to this demo profile.',
  133: 'Choose the full device profile to review the registered clients.',
  135: 'Use the Advanced switch in Settings navigation. The current session can differ from the saved preference.',
  138: 'Choose Add Template and give it a unique name.',
  139: 'Choose Add Template and write a body. Reopen the template in Compose.',
  166: 'Pick a log and clear its sample entries.',
  178: 'Enable scheduled backup and choose a timed schedule first.',
  180: 'Compare every target with its verified copies before removal.',
  181: 'Choose the server deletion action and check which vault copies remain.',
  201: 'Switch the simulated installation to the drive.',
  202: 'Use the example password choices in Portable drive.',
};
for (const item of settings) {
  const n = Number(item.id.slice(1));
  const instruction =
    context[n] ||
    (n >= 142 && n <= 146
      ? 'Enable AI and open a provider. Use the sample simulation for failures. Do not enter real keys.'
      : n >= 149 && n <= 159
        ? 'Add or edit a rule. Inspect conditions, preview affected messages and undo a sample backfill.'
        : '');
  if (instruction) item.detail += ' · ' + instruction;
  if (n === 10) item.action += '&platform=linux';
  if ([38, 59, 60, 61].includes(n)) item.action += '&platform=windows';
  if (n === 133) item.action += '&profile=limit';
  if ([96, 97].includes(n)) item.action += '&profile=studio';
  item.sim =
    n >= 195 && n <= 202
      ? 'portable'
      : n >= 193 && n <= 194
        ? 'restore'
        : n >= 180 && n <= 181
          ? 'archive'
          : n >= 170 && n <= 172
            ? 'import'
            : n >= 167 && n < 180
              ? 'restore'
              : n >= 149 && n <= 159
                ? 'ai'
                : n >= 142 && n <= 146
                  ? 'ai'
                  : n === 133
                    ? 'plans'
                    : [96, 97].includes(n)
                      ? 'setup'
                      : n === 105
                        ? 'transfer'
                        : [114, 43].includes(n)
                          ? 'files'
                          : [10, 37, 38, 53, 59, 60, 61].includes(n)
                            ? 'system'
                            : n >= 67 && n <= 80
                              ? 'alerts'
                              : null;
  item.desktop = item.detail.includes('Desktop only in the phone index');
  const exclusion = globalThis.__MV_PHONE__ && mobileReason(item.id);
  if (exclusion?.status === 'Desktop only') {
    item.desktop = true;
    item.unavailable = true;
    item.detail = 'Desktop only · ' + exclusion.reason;
  }
  if (globalThis.__MV_PHONE__ && mobileTasks[n]) {
    item.desktop = false;
    item.sim = null;
    item.detail = 'Mobile preview · ' + mobileTasks[n];
    if (n === 105) {
      item.title = 'Import from computer';
      item.action = 'settings=accounts&section=devices&label=mobile.import.entry&profile=free';
    }
  }
}
