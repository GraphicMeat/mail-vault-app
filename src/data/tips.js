// The daily tips, in the order they are delivered (one a day, from the day
// after a new install adds its first account; src-core/src/lifecycle_mail.rs
// decides when). A tip is `ready` once its text and art are approved; the
// daemon delivers only the leading run of ready tips (`TIPS_READY`), so an
// unapproved tip in the middle holds back every tip after it.
//
// `groups`: a customization tip's settings, each `{ setting, introKey?,
// tabKey?, columns?, options }` (`columns: 2` or `3`: its options that many to
// a row), `setting` a key of components/tips/tipSettings.js (how it is
// read, set, reset to a new install's and refused) and each option `{ value,
// labelKey | label, hintKey?, preview?, premium? }`, `preview` the kind of sample
// components/tips/TipPreview.jsx draws for it (none: a plain choice), `premium:
// true` an option that needs Premium (SettingTip: its badge for a free user, and
// the lesson's "Premium feature" line and plans for a free user). Reset
// puts every group back to a new install's. `introKey`: the line above the
// options; `settingsAt`: the Settings page that holds more like it ({ tab, section?, labelKey? },
// `labelKey` the setting it lands on, a settingSearchGroups label: scrolled to, highlighted and
// focused as a search result is; none for a page with no such row). `tabs`:
// the groups one at a time under a tab row, each group's `tabKey` its tab.
// `teaserKey`: how the tip before it announces it ("Tomorrow: ..."). `tryKey`: a
// "try it" card above the options, for a tip whose samples are to be played with
// (a group's `hint`: its first sample points at where to start). `whatKey`,
// `remind: { n, labelKey }`, `premiumNudgeKey`: what the tip is about, a link to
// tip n's preview, and a gentle Premium line for a free user (SettingTip).
// `premium`: for a setting Premium gates, `plansKey` (the line above the plans,
// else tips.premiumPlansIntro); a choice made before buying is kept in
// `pendingSetting` (its line: `pendingKey`) and the settings store switches it
// on once billing reports Premium (or, for a setting that only works with Premium and keeps a
// free user's choice, the setting itself: lesson 17). Whether the plans show comes from the
// options' `premium` flags, not from this. An option's `labelVars`: its label's variables.
//
// The explaining parts (components/tips/LessonExplainer.jsx), above a lesson's options or, in a
// lesson with no `groups`, the whole lesson: `keys` (shortcut actions, shown as bound now),
// `chips` ({ code, meaningKey }: a search operator as typed), `points` ({ titleKey, textKey }),
// `noteKey` (a muted line under them) and `extraKey` (a muted closing line). A lesson with no
// `groups` has `actions` ({ kind, labelKey, at? }): `done` closes it as lesson 1's Got it,
// `search` opens search, `filters` search with its filters panel, `settings` the Settings page
// `at` (through lessonSettingsRequest, as every lesson link; `labelKey` as in `settingsAt`). A group may carry `points` too
// (lesson 24's warning signs, each with a `tone`), and a group with no `setting` is only those.
// `sample`: a live sample of the lesson's own (components/tips/LessonSamples.jsx): 'search' and
// 'filters' (a search of the person's mail, its chips under the box), 'explorer' (the mailbox with
// the list's mode controls), 'views' (a view built in the sample, made for real on request),
// 'keep' (Keep in bubble with a sample dock), 'groups' (account groups over a copy of the person's,
// kept for real on request), 'safety' (made-up emails with the reader's warning signs), 'network'
// (the person's own network map).
//
// `phone`: false for a lesson about what only a computer has (a reading pane, backups, keys,
// text inside PDFs), or what the phone's copy of the entry has instead. Its words are the
// same keys, over which the phone has its own `mobile.tips.*` (i18n/index.js).
import tip01 from '../assets/tips/tip-01-archive-vault.webp';
import tip01Still from '../assets/tips/tip-01-archive-vault-still.png';
import tip02 from '../assets/tips/tip-02-folders.webp';
import tip02Still from '../assets/tips/tip-02-folders-still.png';
import tip03 from '../assets/tips/tip-03-reading-pane.webp';
import tip03Still from '../assets/tips/tip-03-reading-pane-still.png';
import tip04 from '../assets/tips/tip-04-conversations.webp';
import tip04Still from '../assets/tips/tip-04-conversations-still.png';
import tip05 from '../assets/tips/tip-05-colors.webp';
import tip05Still from '../assets/tips/tip-05-colors-still.png';
import tip06 from '../assets/tips/tip-06-buttons.webp';
import tip06Still from '../assets/tips/tip-06-buttons-still.png';
import tip07 from '../assets/tips/tip-07-swipes.webp';
import tip07Still from '../assets/tips/tip-07-swipes-still.png';
import tip08 from '../assets/tips/tip-08-mark-read.webp';
import tip08Still from '../assets/tips/tip-08-mark-read-still.png';
import tip09 from '../assets/tips/tip-09-undo-send.webp';
import tip09Still from '../assets/tips/tip-09-undo-send-still.png';
import tip10 from '../assets/tips/tip-10-notifications.webp';
import tip10Still from '../assets/tips/tip-10-notifications-still.png';
import tip11 from '../assets/tips/tip-11-message-list.webp';
import tip11Still from '../assets/tips/tip-11-message-list-still.png';
import tip12 from '../assets/tips/tip-12-backups.webp';
import tip12Still from '../assets/tips/tip-12-backups-still.png';
import tip13 from '../assets/tips/tip-13-after-delete.webp';
import tip13Still from '../assets/tips/tip-13-after-delete-still.png';
import tip14 from '../assets/tips/tip-14-keyboard-shortcuts.webp';
import tip14Still from '../assets/tips/tip-14-keyboard-shortcuts-still.png';
import tip15 from '../assets/tips/tip-15-search.webp';
import tip15Still from '../assets/tips/tip-15-search-still.png';
import tip16 from '../assets/tips/tip-16-filters.webp';
import tip16Still from '../assets/tips/tip-16-filters-still.png';
import tip17 from '../assets/tips/tip-17-attachment-search.webp';
import tip17Still from '../assets/tips/tip-17-attachment-search-still.png';
import tip18 from '../assets/tips/tip-18-explorer-years.webp';
import tip18Still from '../assets/tips/tip-18-explorer-years-still.png';
import tip19 from '../assets/tips/tip-19-views.webp';
import tip19Still from '../assets/tips/tip-19-views-still.png';
import tip20 from '../assets/tips/tip-20-keep-in-bubble.webp';
import tip20Still from '../assets/tips/tip-20-keep-in-bubble-still.png';
import tip21 from '../assets/tips/tip-21-templates.webp';
import tip21Still from '../assets/tips/tip-21-templates-still.png';
import tip22 from '../assets/tips/tip-22-account-groups.webp';
import tip22Still from '../assets/tips/tip-22-account-groups-still.png';
import tip23 from '../assets/tips/tip-23-unsubscribe.webp';
import tip23Still from '../assets/tips/tip-23-unsubscribe-still.png';
import tip24 from '../assets/tips/tip-24-safety-signs.webp';
import tip24Still from '../assets/tips/tip-24-safety-signs-still.png';
import tip25 from '../assets/tips/tip-25-network-activity.webp';
import tip25Still from '../assets/tips/tip-25-network-activity-still.png';
import quizIntro from '../assets/tips/quiz-intro.webp';
import quizIntroStill from '../assets/tips/quiz-intro-still.png';
import quizDone from '../assets/tips/quiz-done.webp';
import quizDoneStill from '../assets/tips/quiz-done-still.png';
import { APP_ICON_NAMES } from '../utils/appIconOptions';

// `art` is an animated WebP; `still` its first frame, shown under reduced motion (TipArt).
const LESSONS = [
  { n: 1, id: 'archive-vault', art: tip01, still: tip01Still, titleKey: 'tips.t1.title', ready: true },
  {
    n: 2, id: 'folders', art: tip02, still: tip02Still, titleKey: 'tips.t2.title', teaserKey: 'tips.t2.teaser', ready: true,
    introKey: 'tips.t2.intro', settingsAt: { tab: 'appearance', section: 'sidebar', labelKey: 'workspace.sidebarFolders' },
    groups: [{
      setting: 'sidebarFolders',
      options: [
        { value: 'tabs', labelKey: 'tips.t2.tabs', hintKey: 'tips.t2.tabsHint', preview: 'sidebar' },
        { value: 'shared', labelKey: 'tips.t2.list', hintKey: 'tips.t2.listHint', preview: 'sidebar' },
        { value: 'tree', labelKey: 'tips.t2.tree', hintKey: 'tips.t2.treeHint', preview: 'sidebar' },
      ],
    }],
  },
  {
    n: 3, id: 'reading-pane', phone: false, art: tip03, still: tip03Still, titleKey: 'tips.t3.title', teaserKey: 'tips.t3.teaser', ready: true,
    introKey: 'tips.t3.intro', settingsAt: { tab: 'appearance', section: 'window', labelKey: 'workspace.readingPane' },
    groups: [{
      setting: 'layoutMode',
      options: [
        { value: 'three-column', labelKey: 'tips.quiz.reading.beside', hintKey: 'tips.quiz.reading.besideHint', preview: 'pane' },
        { value: 'two-column', labelKey: 'tips.quiz.reading.below', hintKey: 'tips.quiz.reading.belowHint', preview: 'pane' },
      ],
    }],
  },
  {
    n: 4, id: 'conversations', art: tip04, still: tip04Still, titleKey: 'tips.t4.title', teaserKey: 'tips.t4.teaser', ready: true,
    introKey: 'tips.t4.intro', settingsAt: { tab: 'appearance', section: 'reading', labelKey: 'settings.appearance.threadMode' },
    groups: [{
      setting: 'threadMode',
      options: [
        { value: 'grouped', labelKey: 'settings.appearance.threadModeGrouped', hintKey: 'settings.appearance.threadModeGroupedHint', preview: 'thread' },
        { value: 'expandable', labelKey: 'settings.appearance.threadModeExpandable', hintKey: 'settings.appearance.threadModeExpandableHint', preview: 'thread' },
        { value: 'flat', labelKey: 'tips.t4.flat', hintKey: 'tips.t4.flatHint', preview: 'thread' },
      ],
    }],
  },
  {
    // Light and dark only: the desktop theme has no "follow the system". "Your own" is the Custom
    // palette, its card holding Settings' own colour editor. The app icons are the ones Settings offers.
    // One tab each: the three one under another were a long scroll.
    n: 5, id: 'colors', art: tip05, still: tip05Still, titleKey: 'tips.t5.title', teaserKey: 'tips.t5.teaser', ready: true,
    introKey: 'tips.t5.intro', settingsAt: { tab: 'appearance', section: 'colors', labelKey: 'settings.appearance.theme' }, tabs: true,
    groups: [
      {
        setting: 'theme', tabKey: 'tips.t5.themeIntro',
        options: [
          { value: 'light', labelKey: 'settings.colors.light', preview: 'theme' },
          { value: 'dark', labelKey: 'settings.colors.dark', preview: 'theme' },
        ],
      },
      {
        setting: 'palette', tabKey: 'tips.t5.paletteIntro',
        options: [
          { value: 'indigo', labelKey: 'settings.colors.indigo', hintKey: 'settings.colors.indigoDescription', preview: 'palette' },
          { value: 'graphite', labelKey: 'settings.colors.graphite', hintKey: 'settings.colors.graphiteDescription', preview: 'palette' },
          { value: 'teal', labelKey: 'settings.colors.teal', hintKey: 'settings.colors.tealDescription', preview: 'palette' },
          { value: 'mono', labelKey: 'settings.colors.mono', hintKey: 'settings.colors.monoDescription', preview: 'palette' },
          { value: 'slate', labelKey: 'settings.colors.slate', hintKey: 'settings.colors.slateDescription', preview: 'palette' },
          { value: 'stone', labelKey: 'settings.colors.stone', hintKey: 'settings.colors.stoneDescription', preview: 'palette' },
          { value: 'sage', labelKey: 'settings.colors.sage', hintKey: 'settings.colors.sageDescription', preview: 'palette' },
          { value: 'clay', labelKey: 'settings.colors.clay', hintKey: 'settings.colors.clayDescription', preview: 'palette' },
          { value: 'blue', labelKey: 'settings.colors.blue', hintKey: 'settings.colors.blueDescription', preview: 'palette' },
          { value: 'custom', labelKey: 'tips.t5.yourOwn', hintKey: 'settings.colors.customDescription', preview: 'customPalette' },
        ],
      },
      {
        setting: 'appIcon', tabKey: 'settings.icons.title', columns: 3,
        options: APP_ICON_NAMES.map((name) => ({ value: name, labelKey: `settings.icons.${name}`, preview: 'appIcon' })),
      },
    ],
  },
  {
    // The quick action presets that exist (utils/quickActionPresets.js): there is no Apple Mail one.
    // Then the buttons' colours, the three colour styles Settings offers, in a tab of their own.
    n: 6, id: 'buttons', art: tip06, still: tip06Still, titleKey: 'tips.t6.title', teaserKey: 'tips.t6.teaser', ready: true,
    introKey: 'tips.t6.intro', tryKey: 'tips.t6.try', settingsAt: { tab: 'appearance', section: 'quick-actions', labelKey: 'quickActions.presets' }, tabs: true,
    groups: [{
      setting: 'quickActionPreset', tabKey: 'tips.t6.buttonsTab', introKey: 'tips.t6.presetIntro', hint: true,
      options: [
        { value: 'mailvault', labelKey: 'quickActions.preset.mailvault', hintKey: 'tips.t6.mailvaultHint', preview: 'quickActions' },
        { value: 'gmail', labelKey: 'quickActions.preset.gmail', hintKey: 'tips.t6.gmailHint', preview: 'quickActions' },
        { value: 'outlook', labelKey: 'quickActions.preset.outlook', hintKey: 'tips.t6.outlookHint', preview: 'quickActions' },
        { value: 'thunderbird', labelKey: 'quickActions.preset.thunderbird', hintKey: 'tips.t6.thunderbirdHint', preview: 'quickActions' },
      ],
    }, {
      setting: 'quickActionPalette', tabKey: 'tips.t6.coloursIntro',
      options: [
        { value: 'neutral', labelKey: 'quickActions.palette.neutral', hintKey: 'tips.t6.neutralHint', preview: 'buttonColours' },
        { value: 'semantic', labelKey: 'quickActions.palette.semantic', hintKey: 'tips.t6.semanticHint', preview: 'buttonColours' },
        { value: 'custom', labelKey: 'quickActions.palette.custom', hintKey: 'tips.t6.customHint', preview: 'buttonColours' },
      ],
    }],
  },
  {
    n: 7, id: 'swipes', art: tip07, still: tip07Still, titleKey: 'tips.t7.title', teaserKey: 'tips.t7.teaser', ready: true,
    introKey: 'tips.t7.intro', settingsAt: { tab: 'mail-preferences', section: 'behavior', labelKey: 'settings.behavior.swipe.title' },
    groups: [
      {
        setting: 'swipeLeftAction', introKey: 'tips.t7.leftIntro',
        options: [
          { value: 'archive', labelKey: 'common.archive', preview: 'swipe' },
          { value: 'delete', labelKey: 'common.delete', preview: 'swipe' },
          { value: 'snooze', labelKey: 'snooze.action', preview: 'swipe' },
        ],
      },
      {
        setting: 'swipeRightAction', introKey: 'tips.t7.rightIntro',
        options: [
          { value: 'toggleRead', labelKey: 'settings.behavior.swipe.toggleRead', preview: 'swipe' },
          { value: 'star', labelKey: 'settings.behavior.swipe.star', preview: 'swipe' },
        ],
      },
    ],
  },
  {
    n: 8, id: 'mark-read', art: tip08, still: tip08Still, titleKey: 'tips.t8.title', teaserKey: 'tips.t8.teaser', ready: true,
    introKey: 'tips.t8.intro', settingsAt: { tab: 'mail-preferences', section: 'behavior', labelKey: 'settings.behavior.markEmailsRead' },
    groups: [{
      setting: 'markAsReadMode',
      options: [
        { value: 'auto', labelKey: 'settings.behavior.immediatelyWhenOpened', hintKey: 'tips.t8.autoHint', preview: 'markRead' },
        { value: 'delay', labelKey: 'settings.behavior.afterShortDelay', hintKey: 'tips.t8.delayHint', preview: 'markRead' },
        { value: 'manual', labelKey: 'settings.behavior.manuallyOnly', hintKey: 'tips.t8.manualHint', preview: 'markRead' },
      ],
    }],
  },
  {
    // Undo send is the send delay; the shortest Settings offers is 15 seconds.
    n: 9, id: 'undo-send', art: tip09, still: tip09Still, titleKey: 'tips.t9.title', teaserKey: 'tips.t9.teaser', ready: true,
    introKey: 'tips.t9.intro', settingsAt: { tab: 'mail-preferences', section: 'behavior', labelKey: 'settings.behavior.sendDelay' },
    groups: [{
      setting: 'sendDelay',
      options: [
        { value: 0, labelKey: 'settings.behavior.offSendImmediately', hintKey: 'tips.t9.offHint', preview: 'undoSend' },
        { value: 15, labelKey: 'settings.behavior.seconds15', hintKey: 'tips.t9.delayHint', preview: 'undoSend' },
        { value: 30, labelKey: 'settings.behavior.seconds30', hintKey: 'tips.t9.delayHint', preview: 'undoSend' },
        { value: 60, labelKey: 'settings.behavior.minute1', hintKey: 'tips.t9.delayHint', preview: 'undoSend' },
      ],
    }],
  },
  {
    // The sound picker is a Mac's only, as in Settings; there is no "important senders only".
    n: 10, id: 'notifications', art: tip10, still: tip10Still, titleKey: 'tips.t10.title', teaserKey: 'tips.t10.teaser', ready: true,
    introKey: 'tips.t10.intro', settingsAt: { tab: 'mail-preferences', section: 'notifications', labelKey: 'settings.notifications.enableDesktopNotifications' },
    groups: [
      {
        setting: 'notifications',
        options: [
          { value: 'on', labelKey: 'tips.quiz.notify.on', hintKey: 'tips.quiz.notify.onHint', preview: 'notification' },
          { value: 'off', labelKey: 'tips.quiz.notify.off', hintKey: 'tips.quiz.notify.offHint', preview: 'notification' },
        ],
      },
      {
        // The macOS sounds keep their own names, as Settings shows them.
        setting: 'notificationSound', introKey: 'tips.t10.soundIntro',
        options: [
          { value: 'Glass', label: 'Glass', preview: 'sound' },
          { value: 'Ping', label: 'Ping', preview: 'sound' },
          { value: 'Pop', label: 'Pop', preview: 'sound' },
          { value: 'Purr', label: 'Purr', preview: 'sound' },
          { value: 'Tink', label: 'Tink', preview: 'sound' },
          // Silence has nothing to play.
          { value: 'none', labelKey: 'settings.notifications.soundOff' },
        ],
      },
    ],
  },
  {
    // Three settings one under another read as too much: one tab each.
    n: 11, id: 'message-list', art: tip11, still: tip11Still, titleKey: 'tips.t11.title', teaserKey: 'tips.t11.teaser', ready: true,
    introKey: 'tips.t11.intro', settingsAt: { tab: 'appearance', section: 'message-list', labelKey: 'workspace.messageRows' }, tabs: true,
    groups: [
      {
        setting: 'emailListStyle', tabKey: 'tips.t11.rowsIntro',
        options: [
          { value: 'compact', labelKey: 'workspace.twoLineRows', hintKey: 'tips.t11.twoLinesHint', preview: 'list' },
          { value: 'default', labelKey: 'workspace.singleLineRows', hintKey: 'tips.t11.oneLineHint', preview: 'list' },
        ],
      },
      {
        setting: 'listDensity', tabKey: 'tips.t11.densityIntro',
        options: [
          { value: 'comfortable', labelKey: 'workspace.sidebarDensityComfortable', hintKey: 'tips.t11.comfortableHint', preview: 'list' },
          { value: 'compact', labelKey: 'workspace.sidebarDensityCompact', hintKey: 'tips.t11.compactHint', preview: 'list' },
        ],
      },
      {
        setting: 'listPreviewLines', tabKey: 'tips.t11.previewTab', introKey: 'tips.t11.linesIntro',
        options: [
          { value: 0, labelKey: 'listPreview.off', hintKey: 'listPreview.offHint', preview: 'list' },
          { value: 1, labelKey: 'listPreview.one', preview: 'list' },
          { value: 2, labelKey: 'listPreview.two', preview: 'list' },
          { value: 3, labelKey: 'listPreview.three', preview: 'list' },
        ],
      },
    ],
  },
  {
    // Automatic backup and how often, as one choice (Settings > Backup > Schedule). "At set hours"
    // needs its hour picker and the backup folder a native folder grant: both stay in Settings.
    // First what a backup is, a link back to tip 1 (where mail lives), and for a free user a gentle
    // line about Premium, which the schedule needs.
    n: 12, id: 'backups', phone: false, art: tip12, still: tip12Still, titleKey: 'tips.t12.title', teaserKey: 'tips.t12.teaser', ready: true,
    whatKey: 'tips.t12.what', introKey: 'tips.t12.intro', remind: { n: 1, labelKey: 'tips.t12.remind' },
    premiumNudgeKey: 'tips.t12.premiumNudge', settingsAt: { tab: 'backup', section: 'schedule', labelKey: 'settings.backup.schedule.automaticBackup' },
    premium: { plansKey: 'tips.t12.plansIntro', pendingKey: 'tips.t12.pending', pendingSetting: 'pendingBackupSchedule' },
    groups: [{
      setting: 'backupSchedule',
      options: [
        { value: 'off', labelKey: 'tips.t12.off', hintKey: 'tips.t12.offHint', preview: 'backup' },
        { value: 'daily', labelKey: 'settings.backup.schedule.onceADayIdle', preview: 'backup', premium: true },
        { value: 'weekly', labelKey: 'settings.backup.schedule.onceAWeekIdle', preview: 'backup', premium: true },
        { value: 'hourly', labelKey: 'settings.backup.schedule.everyHourIdle', preview: 'backup', premium: true },
      ],
    }],
  },
  {
    // Delete, Undo, Deleted emails (Settings > Storage) and the vault; Put back on server for an only
    // copy. Outlook accounts recover into the vault only (the daemon refuses Recover to server).
    // What opens after a delete is Settings' choice, its three plain ones (Settings has the unread ones too).
    n: 13, id: 'after-delete', phone: { points: [{ titleKey: 'tips.t13.undoTitle', textKey: 'tips.t13.undoText' }, { titleKey: 'tips.t13.deletedTitle', textKey: 'tips.t13.deletedText' }, { titleKey: 'tips.t13.vaultTitle', textKey: 'tips.t13.vaultText' }], noteKey: null }, art: tip13, still: tip13Still, titleKey: 'tips.t13.title', teaserKey: 'tips.t13.teaser', ready: true,
    whatKey: 'tips.t13.what', points: [{ titleKey: 'tips.t13.undoTitle', textKey: 'tips.t13.undoText' }, { titleKey: 'tips.t13.deletedTitle', textKey: 'tips.t13.deletedText' }, { titleKey: 'tips.t13.putBackTitle', textKey: 'tips.t13.putBackText' }, { titleKey: 'tips.t13.vaultTitle', textKey: 'tips.t13.vaultText' }], noteKey: 'tips.t13.outlook',
    remind: { n: 1, labelKey: 'tips.t12.remind' }, introKey: 'tips.t13.intro', settingsAt: { tab: 'mail-preferences', section: 'behavior', labelKey: 'settings.behavior.whenAnEmailIsDeleted' }, tabs: true,
    groups: [
      {
        setting: 'deletedRetentionDays', tabKey: 'tips.t13.keepTab',
        options: [
          { value: 1, labelKey: 'deletedBin.days', labelVars: { count: 1 }, hintKey: 'tips.t13.days1Hint' },
          { value: 3, labelKey: 'deletedBin.days', labelVars: { count: 3 }, hintKey: 'tips.t13.days3Hint' },
          { value: 7, labelKey: 'deletedBin.days', labelVars: { count: 7 }, hintKey: 'tips.t13.days7Hint' },
          { value: 14, labelKey: 'deletedBin.days', labelVars: { count: 14 }, hintKey: 'tips.t13.days14Hint' },
          { value: 30, labelKey: 'deletedBin.days', labelVars: { count: 30 }, hintKey: 'tips.t13.days30Hint' },
        ],
      },
      {
        setting: 'afterDeleteSelect', tabKey: 'tips.t13.afterTab', introKey: 'tips.t13.afterIntro',
        options: [
          { value: 'none', labelKey: 'settings.behavior.afterDeleteSelectNothing', hintKey: 'settings.behavior.afterDeleteNothingHint' },
          { value: 'next', labelKey: 'settings.behavior.afterDeleteSelectNext', hintKey: 'settings.behavior.afterDeleteNextHint' },
          { value: 'previous', labelKey: 'settings.behavior.afterDeleteSelectPrevious', hintKey: 'settings.behavior.afterDeletePreviousHint' },
        ],
      },
    ],
  },
  {
    // The keys as bound now (a changed one too); Off turns every shortcut off, the ⌘ ones too.
    n: 14, id: 'keyboard-shortcuts', phone: false, art: tip14, still: tip14Still, titleKey: 'tips.t14.title', teaserKey: 'tips.t14.teaser', ready: true,
    whatKey: 'tips.t14.what', introKey: 'tips.t14.intro', extraKey: 'tips.t14.extra', settingsAt: { tab: 'mail-preferences', section: 'shortcuts', labelKey: 'settings.shortcuts.enableKeyboardShortcuts' },
    keys: ['nextEmail', 'prevEmail', 'reply', 'replyAll', 'forward', 'archive', 'delete', 'toggleStar', 'compose', 'focusSearch',
      'toggleSelect', 'goToInbox', 'undo', 'openSettings', 'togglePrivacyMode', 'showShortcuts'],
    groups: [{
      setting: 'keyboardShortcutsEnabled',
      options: [
        { value: true, labelKey: 'tips.t14.on', hintKey: 'tips.t14.onHint' },
        { value: false, labelKey: 'tips.t14.off', hintKey: 'tips.t14.offHint' },
      ],
    }],
  },
  {
    // The operators utils/searchQuery.js reads, subject: and is:starred among them. Its sample searches
    // the person's own mail; a chip adds itself to the sample's box.
    n: 15, id: 'search', art: tip15, still: tip15Still, titleKey: 'tips.t15.title', teaserKey: 'tips.t15.teaser', ready: true,
    whatKey: 'tips.t15.what', sample: 'search',
    chips: [
      { code: 'from:anna', meaningKey: 'search.operators.from' },
      { code: 'to:sam', meaningKey: 'search.operators.to' },
      { code: 'subject:invoice', meaningKey: 'tips.t15.subject' },
      { code: 'in:sent', meaningKey: 'tips.t15.in' },
      { code: 'has:attachment', meaningKey: 'search.operators.hasAttachment' },
      { code: 'is:unread', meaningKey: 'search.operators.isUnread' },
      { code: 'is:starred', meaningKey: 'search.operators.isStarred' },
      { code: 'after:2026-01-01', meaningKey: 'tips.t15.after' },
      { code: 'before:2026-02-01', meaningKey: 'tips.t15.before' },
      { code: '-word', meaningKey: 'tips.t15.exclude' },
      { code: 'tag:"Big trip"', meaningKey: 'tips.t15.tag' },
    ],
    points: [{ titleKey: 'tips.t15.whereTitle', textKey: 'tips.t15.whereText' }, { titleKey: 'tips.t15.operatorsTitle', textKey: 'tips.t15.operatorsText' }, { titleKey: 'tips.t15.againTitle', textKey: 'tips.t15.againText' }],
    actions: [{ kind: 'done', labelKey: 'tips.t1.gotIt' }],
  },
  {
    // Search Filters (SearchBar): Has attachments and Starred, the date presets, Folder and From. Its
    // sample is 15's search with the filters' fields (SearchFilterFields) under the box.
    n: 16, id: 'filters', art: tip16, still: tip16Still, titleKey: 'tips.t16.title', teaserKey: 'tips.t16.teaser', ready: true,
    whatKey: 'tips.t16.what', sample: 'filters', points: [{ titleKey: 'tips.t16.attachmentsTitle', textKey: 'tips.t16.attachmentsText' }, { titleKey: 'tips.t16.datesTitle', textKey: 'tips.t16.datesText' }, { titleKey: 'tips.t16.moreTitle', textKey: 'tips.t16.moreText' }],
    chips: [{ code: 'has:attachment is:starred after:2026-03-01 before:2026-04-01', meaningKey: 'tips.t16.typed' }],
    extraKey: 'tips.t16.extra',
    actions: [{ kind: 'done', labelKey: 'tips.t1.gotIt' }],
  },
  {
    // Both work only with Premium (useSearchIndexConfig) but keep a free user's choice, as Settings
    // does: on by default, so they start by themselves once Premium is active. Image text is a Mac's
    // only and needs attachment search on.
    n: 17, id: 'attachment-search', phone: false, art: tip17, still: tip17Still, titleKey: 'tips.t17.title', teaserKey: 'tips.t17.teaser', ready: true,
    whatKey: 'tips.t17.what', points: [{ titleKey: 'tips.t17.foundTitle', textKey: 'tips.t17.foundText' }, { titleKey: 'tips.t17.buildsTitle', textKey: 'tips.t17.buildsText' }], premiumNudgeKey: 'tips.t17.premiumNudge',
    introKey: 'tips.t17.intro', settingsAt: { tab: 'storage', section: 'search-index', labelKey: 'settings.searchIndex.attachments' },
    premium: { plansKey: 'tips.t17.plansIntro', pendingKey: 'tips.t17.pending', pendingSetting: 'searchIndexAttachments' },
    groups: [
      {
        setting: 'searchIndexAttachments',
        options: [
          { value: true, labelKey: 'tips.t14.on', hintKey: 'tips.t17.onHint', premium: true },
          { value: false, labelKey: 'tips.t14.off', hintKey: 'tips.t17.offHint' },
        ],
      },
      {
        setting: 'searchIndexImageText', introKey: 'tips.t17.imageIntro',
        options: [
          { value: true, labelKey: 'tips.t14.on', hintKey: 'tips.t17.imageOnHint', premium: true },
          { value: false, labelKey: 'tips.t14.off', hintKey: 'tips.t17.imageOffHint' },
        ],
      },
    ],
  },
  {
    // The list's toolbar holds both switches: Settings has no page for them, so no "More like this".
    // Its sample is the mailbox with the toolbar's own controls and the real Explorer.
    n: 18, id: 'explorer-years', art: tip18, still: tip18Still, titleKey: 'tips.t18.title', teaserKey: 'tips.t18.teaser', ready: true,
    whatKey: 'tips.t18.what', sample: 'explorer',
    points: [{ titleKey: 'tips.t18.whereTitle', textKey: 'tips.t18.whereText' }, { titleKey: 'tips.t18.drillTitle', textKey: 'tips.t18.drillText' },
      { titleKey: 'tips.t18.backTitle', textKey: 'tips.t18.backText' }, { titleKey: 'tips.t18.timelineTitle', textKey: 'tips.t18.timelineText' }],
    introKey: 'tips.t18.intro', tabs: true,
    groups: [
      {
        setting: 'emailListView', tabKey: 'tips.t18.viewTab',
        options: [
          { value: 'list', labelKey: 'explorer.list', hintKey: 'tips.t18.listHint' },
          { value: 'explorer', labelKey: 'explorer.name', hintKey: 'tips.t18.explorerHint' },
        ],
      },
      {
        setting: 'explorerDateDepth', tabKey: 'explorer.dateDepth',
        options: [
          { value: 'month', labelKey: 'explorer.month', hintKey: 'tips.t18.monthHint' },
          { value: 'day', labelKey: 'explorer.day', hintKey: 'tips.t18.dayHint' },
        ],
      },
    ],
  },
  {
    // The free plan keeps 3 views of your own; the three starters do not count (utils/viewLimit.js).
    // Its sample builds a view over the person's own mail; Make this view and Hide it are real.
    n: 19, id: 'views', art: tip19, still: tip19Still, titleKey: 'tips.t19.title', teaserKey: 'tips.t19.teaser', ready: true,
    whatKey: 'tips.t19.what', sample: 'views', points: [{ titleKey: 'tips.t19.makeTitle', textKey: 'tips.t19.makeText' }, { titleKey: 'tips.t19.hideTitle', textKey: 'tips.t19.hideText' }, { titleKey: 'tips.t19.againTitle', textKey: 'tips.t19.againText' }], noteKey: 'tips.t19.note',
    premiumNudgeKey: 'tips.t19.premiumNudge', introKey: 'tips.t19.intro', settingsAt: { tab: 'appearance', section: 'sidebar', labelKey: 'workspace.sidebarItems' },
    groups: [{
      setting: 'sidebarViews',
      options: [
        { value: 'show', labelKey: 'tips.t19.show', hintKey: 'tips.t19.showHint' },
        { value: 'hide', labelKey: 'tips.t19.hide', hintKey: 'tips.t19.hideHint' },
      ],
    }],
  },
  {
    // The owner's "bookmark": the app calls it Keep in bubble (keep.add). Reader only, never a row action.
    // Its sample keeps the person's own emails in a sample dock; the real kept list is never touched.
    n: 20, id: 'keep-in-bubble', art: tip20, still: tip20Still, titleKey: 'tips.t20.title', teaserKey: 'tips.t20.teaser', ready: true,
    whatKey: 'tips.t20.what', sample: 'keep', points: [{ titleKey: 'tips.t20.bubbleTitle', textKey: 'tips.t20.bubbleText' }, { titleKey: 'tips.t20.openTitle', textKey: 'tips.t20.openText' }, { titleKey: 'tips.t20.threadTitle', textKey: 'tips.t20.threadText' }, { titleKey: 'tips.t20.localTitle', textKey: 'tips.t20.localText' }],
    actions: [{ kind: 'done', labelKey: 'tips.t1.gotIt' }],
  },
  {
    // Fill-in fields as utils/templateFields.js reads them.
    n: 21, id: 'templates', art: tip21, still: tip21Still, titleKey: 'tips.t21.title', teaserKey: 'tips.t21.teaser', ready: true,
    whatKey: 'tips.t21.what', points: [{ titleKey: 'tips.t21.saveTitle', textKey: 'tips.t21.saveText' }, { titleKey: 'tips.t21.useTitle', textKey: 'tips.t21.useText' }, { titleKey: 'tips.t21.fieldsTitle', textKey: 'tips.t21.fieldsText' }, { titleKey: 'tips.t21.tidyTitle', textKey: 'tips.t21.tidyText' }, { titleKey: 'tips.t21.replyTitle', textKey: 'tips.t21.replyText' }],
    actions: [{ kind: 'settings', labelKey: 'tips.t21.add', at: { tab: 'templates' } }, { kind: 'done', labelKey: 'tips.t1.gotIt' }],
  },
  {
    // Its sample edits a copy of the person's groups beside their own account list; Keep these groups is real.
    n: 22, id: 'account-groups', art: tip22, still: tip22Still, titleKey: 'tips.t22.title', teaserKey: 'tips.t22.teaser', ready: true,
    whatKey: 'tips.t22.what', sample: 'groups', points: [{ titleKey: 'tips.t22.makeTitle', textKey: 'tips.t22.makeText' }, { titleKey: 'tips.t22.nothingTitle', textKey: 'tips.t22.nothingText' }], introKey: 'tips.t22.intro', settingsAt: { tab: 'appearance', section: 'sidebar', labelKey: 'workspace.groupRows' },
    groups: [{
      setting: 'sidebarGroupStyle', columns: 3,
      options: [
        { value: 'tinted', labelKey: 'workspace.groupRowsTinted', hintKey: 'tips.t22.tintedHint', preview: 'groupRows' },
        { value: 'bubble', labelKey: 'workspace.groupRowsBubble', hintKey: 'tips.t22.bubbleHint', preview: 'groupRows' },
        { value: 'trailing', labelKey: 'workspace.groupRowsTrailing', hintKey: 'tips.t22.trailingHint', preview: 'groupRows' },
      ],
    }],
  },
  {
    n: 23, id: 'unsubscribe', art: tip23, still: tip23Still, titleKey: 'tips.t23.title', teaserKey: 'tips.t23.teaser', ready: true,
    whatKey: 'tips.t23.what', points: [{ titleKey: 'tips.t23.howTitle', textKey: 'tips.t23.howText' }, { titleKey: 'tips.t23.lostTitle', textKey: 'tips.t23.lostText' }, { titleKey: 'tips.t23.allTitle', textKey: 'tips.t23.allText' }],
    actions: [{ kind: 'settings', labelKey: 'tips.t23.show', at: { tab: 'unsubscribe', labelKey: 'unsubscribe.subscriptions' } }, { kind: 'done', labelKey: 'tips.t1.gotIt' }],
  },
  {
    // The signs as the email shows them (alert.*), each tab its signs and, but for Sender, its setting.
    // Blocking trackers needs Premium (the store refuses a free user's switch); spotting them is free.
    // Its sample opens made-up emails, one per sign, with the reader's own signs and link-safety dialog.
    n: 24, id: 'safety-signs', art: tip24, still: tip24Still, titleKey: 'tips.t24.title', teaserKey: 'tips.t24.teaser', ready: true,
    whatKey: 'tips.t24.whatSigns', sample: 'safety', premiumNudgeKey: 'tips.t24.premiumNudge', settingsAt: { tab: 'security', labelKey: 'settings.security.clickConfirmation' }, tabs: true,
    premium: { plansKey: 'tips.t24.plansIntro' },
    groups: [
      {
        setting: 'linkSafetyClickConfirm', tabKey: 'tips.t24.linksTab', introKey: 'tips.t24.linksIntro',
        points: [
          { tone: 'danger', titleKey: 'alert.link.dangerousLinksDetected', textKey: 'tips.t24.dangerousText' },
          { tone: 'warning', titleKey: 'alert.link.suspiciousLinksDetected', textKey: 'tips.t24.suspiciousText' },
        ],
        options: [
          { value: true, labelKey: 'tips.t24.askFirst', hintKey: 'tips.t24.askHint' },
          { value: false, labelKey: 'tips.t24.openIt', hintKey: 'tips.t24.openHint' },
        ],
      },
      {
        tabKey: 'tips.t24.senderTab',
        points: [
          { tone: 'danger', titleKey: 'alert.sender.senderImpersonationDetected', textKey: 'tips.t24.impersonationText' },
          { tone: 'warning', titleKey: 'alert.sender.suspiciousSenderName', textKey: 'tips.t24.senderNameText' },
          { tone: 'warning', titleKey: 'alert.replyTo.domainMismatch', textKey: 'tips.t24.replyToText' },
        ],
      },
      {
        setting: 'trackerBlockingEnabled', tabKey: 'tips.t24.trackersTab', introKey: 'tips.t24.trackersIntro',
        points: [
          { tone: 'warning', titleKey: 'tips.t24.tracksTitle', textKey: 'tips.t24.tracksText' },
          { tone: 'accent', titleKey: 'tips.t24.blockedTitle', textKey: 'tips.t24.blockedText' },
        ],
        options: [
          { value: true, labelKey: 'tips.t24.block', hintKey: 'tips.t24.blockHint', premium: true },
          { value: false, labelKey: 'tips.t24.dontBlock', hintKey: 'tips.t24.dontBlockHint' },
        ],
      },
      {
        setting: 'holdExternalContent', tabKey: 'tips.t24.imagesTab', introKey: 'tips.t24.imagesIntro',
        options: [
          { value: false, labelKey: 'tips.t24.loadThem', hintKey: 'tips.t24.loadHint' },
          { value: true, labelKey: 'tips.t24.askFirst', hintKey: 'tips.t24.holdHint' },
        ],
      },
    ],
  },
  {
    // Its sample reads the person's own connection history (the daemon's log) into the real map.
    n: 25, id: 'network-activity', art: tip25, still: tip25Still, titleKey: 'tips.t25.title', teaserKey: 'tips.t25.teaser', ready: true,
    whatKey: 'tips.t25.what', sample: 'network', points: [{ titleKey: 'tips.t25.purposeTitle', textKey: 'tips.t25.purposeText' }, { titleKey: 'tips.t25.whereTitle', textKey: 'tips.t25.whereText' }, { titleKey: 'tips.t25.trackersTitle', textKey: 'tips.t25.trackersText' }, { titleKey: 'tips.t25.staysTitle', textKey: 'tips.t25.staysText' }],
    actions: [{ kind: 'settings', labelKey: 'tips.t25.show', at: { tab: 'network-activity' } }, { kind: 'done', labelKey: 'tips.t1.gotIt' }],
  },
];

// The phone's lessons are these too, numbered as it delivers them.
export const TIPS = Object.freeze(import.meta.env.ARIA_PHONE
  ? LESSONS.filter(tip => tip.phone !== false).map((tip, i) => ({ ...tip, ...tip.phone, n: i + 1 }))
  : LESSONS);

/** On the computer: the number each lesson has on the phone, null for one it lacks (the phone's QR code). */
export const phoneLessonNumbers = () => {
  let n = 0;
  return LESSONS.map(tip => (tip.phone === false ? null : (n += 1)));
};

/** The quiz's art: its first screen and its summary. */
export const QUIZ_ART = Object.freeze({
  intro: { art: quizIntro, still: quizIntroStill },
  done: { art: quizDone, still: quizDoneStill },
});

/** How many tips, from tip 1, may be delivered: the leading run of ready ones. */
export const TIPS_READY = (() => {
  const gap = TIPS.findIndex(tip => !tip.ready);
  return gap < 0 ? TIPS.length : gap;
})();

/** The tip a lifecycle row (`tip:<n>`) shows, or null for one this app cannot show. */
export function tipForRow(row) {
  if (row?.kind !== 'tip') return null;
  const n = Number(String(row.id).slice('tip:'.length));
  return Number.isInteger(n) && n >= 1 && n <= TIPS_READY ? TIPS[n - 1] : null;
}

/** The tip that follows tip `n`, when it is ready to come tomorrow. */
export function nextTip(n) {
  return n < TIPS_READY ? TIPS[n] : null;
}

/**
 * The tip after tip `n` in the registry, ready or not (a tip's footer names it and opens its
 * preview); null after the last.
 */
export function followingTip(n) {
  return TIPS[n] ?? null;
}
