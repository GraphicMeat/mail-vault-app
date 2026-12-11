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
// options; `settingsAt`: the Settings page that holds more like it. `tabs`:
// the groups one at a time under a tab row, each group's `tabKey` its tab.
// `teaserKey`: how the tip before it announces it ("Tomorrow: ..."). `tryKey`: a
// "try it" card above the options, for a tip whose samples are to be played with
// (a group's `hint`: its first sample points at where to start). `whatKey`,
// `remind: { n, labelKey }`, `premiumNudgeKey`: what the tip is about, a link to
// tip n's preview, and a gentle Premium line for a free user (SettingTip).
// `premium`: for a setting Premium gates, `plansKey` (the line above the plans,
// else tips.premiumPlansIntro); a choice made before buying is kept in
// `pendingSetting` (its line: `pendingKey`) and the settings store switches it
// on once billing reports Premium. Whether the plans show comes from the
// options' `premium` flags, not from this.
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
import quizIntro from '../assets/tips/quiz-intro.webp';
import quizIntroStill from '../assets/tips/quiz-intro-still.png';
import quizDone from '../assets/tips/quiz-done.webp';
import quizDoneStill from '../assets/tips/quiz-done-still.png';
import { APP_ICON_NAMES } from '../utils/appIconOptions';

// `art` is an animated WebP; `still` its first frame, shown under reduced motion (TipArt).
export const TIPS = Object.freeze([
  { n: 1, id: 'archive-vault', art: tip01, still: tip01Still, titleKey: 'tips.t1.title', ready: true },
  {
    n: 2, id: 'folders', art: tip02, still: tip02Still, titleKey: 'tips.t2.title', teaserKey: 'tips.t2.teaser', ready: true,
    introKey: 'tips.t2.intro', settingsAt: { tab: 'appearance', section: 'sidebar' },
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
    n: 3, id: 'reading-pane', art: tip03, still: tip03Still, titleKey: 'tips.t3.title', teaserKey: 'tips.t3.teaser', ready: false,
    introKey: 'tips.t3.intro', settingsAt: { tab: 'appearance', section: 'window' },
    groups: [{
      setting: 'layoutMode',
      options: [
        { value: 'three-column', labelKey: 'tips.quiz.reading.beside', hintKey: 'tips.quiz.reading.besideHint', preview: 'pane' },
        { value: 'two-column', labelKey: 'tips.quiz.reading.below', hintKey: 'tips.quiz.reading.belowHint', preview: 'pane' },
      ],
    }],
  },
  {
    n: 4, id: 'conversations', art: tip04, still: tip04Still, titleKey: 'tips.t4.title', teaserKey: 'tips.t4.teaser', ready: false,
    introKey: 'tips.t4.intro', settingsAt: { tab: 'appearance', section: 'reading' },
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
    n: 5, id: 'colors', art: tip05, still: tip05Still, titleKey: 'tips.t5.title', teaserKey: 'tips.t5.teaser', ready: false,
    introKey: 'tips.t5.intro', settingsAt: { tab: 'appearance', section: 'colors' }, tabs: true,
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
    n: 6, id: 'buttons', art: tip06, still: tip06Still, titleKey: 'tips.t6.title', teaserKey: 'tips.t6.teaser', ready: false,
    introKey: 'tips.t6.intro', tryKey: 'tips.t6.try', settingsAt: { tab: 'appearance', section: 'quick-actions' }, tabs: true,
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
    n: 7, id: 'swipes', art: tip07, still: tip07Still, titleKey: 'tips.t7.title', teaserKey: 'tips.t7.teaser', ready: false,
    introKey: 'tips.t7.intro', settingsAt: { tab: 'mail-preferences', section: 'behavior' },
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
    n: 8, id: 'mark-read', art: tip08, still: tip08Still, titleKey: 'tips.t8.title', teaserKey: 'tips.t8.teaser', ready: false,
    introKey: 'tips.t8.intro', settingsAt: { tab: 'mail-preferences', section: 'behavior' },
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
    n: 9, id: 'undo-send', art: tip09, still: tip09Still, titleKey: 'tips.t9.title', teaserKey: 'tips.t9.teaser', ready: false,
    introKey: 'tips.t9.intro', settingsAt: { tab: 'mail-preferences', section: 'behavior' },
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
    n: 10, id: 'notifications', art: tip10, still: tip10Still, titleKey: 'tips.t10.title', teaserKey: 'tips.t10.teaser', ready: false,
    introKey: 'tips.t10.intro', settingsAt: { tab: 'mail-preferences', section: 'notifications' },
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
    n: 11, id: 'message-list', art: tip11, still: tip11Still, titleKey: 'tips.t11.title', teaserKey: 'tips.t11.teaser', ready: false,
    introKey: 'tips.t11.intro', settingsAt: { tab: 'appearance', section: 'message-list' }, tabs: true,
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
    n: 12, id: 'backups', art: tip12, still: tip12Still, titleKey: 'tips.t12.title', teaserKey: 'tips.t12.teaser', ready: false,
    whatKey: 'tips.t12.what', introKey: 'tips.t12.intro', remind: { n: 1, labelKey: 'tips.t12.remind' },
    premiumNudgeKey: 'tips.t12.premiumNudge', settingsAt: { tab: 'backup', section: 'schedule' },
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
]);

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
