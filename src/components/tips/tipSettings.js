// What each setting a customization tip offers is, to the tip (src/data/tips.js
// `groups[].setting`): how to read it from its store (`read`, in the options'
// terms; `store: 'theme'` reads the theme store), how to set it (`write`, the
// store's own setters), how Reset puts it back to a new install's (`reset`),
// and when the app would refuse an option now (`refusal(value, ctx)`: the
// catalog key of why, or null). `available(ctx)`: whether the group shows here.
// A `write` (and `reset`) may answer with a promise: the setting is set when it
// settles, and `errorKey` says so when it fails.
import { useMemo } from 'react';
import { hasPremiumAccess, isTrackerBlockingActive, normalizeListPreviewLines, useSettingsStore } from '../../stores/settingsStore';
import { useThemeStore } from '../../stores/themeStore';
import { QUICK_ACTION_PRESETS, applyQuickActionPreset } from '../../utils/quickActionPresets';
import { QUICK_ACTION_SURFACES, normalizeQuickActions } from '../../utils/quickActions';
import { normalizeNotificationSound } from '../../utils/notificationSounds';
import { applyAppIcon, normalizeAppIcon } from '../../utils/appIcon';
import { NEW_INSTALL_SIDEBAR_HIDDEN, normalizeSidebarHidden } from '../../utils/sidebarCustomize';

const settings = () => useSettingsStore.getState();
const theme = () => useThemeStore.getState();
const fresh = () => useSettingsStore.getInitialState();
const freshTheme = () => useThemeStore.getInitialState();

/**
 * The buttons' colours in a quick actions setting, as tip 6 offers them: the colour style (the
 * row's, which the tip sets on every surface) and each action's own colour (Custom colors).
 */
export function buttonColours(quickActions) {
  const { defaults } = normalizeQuickActions(quickActions);
  const colours = {};
  for (const surface of QUICK_ACTION_SURFACES) {
    for (const entry of defaults[surface].entries) if (entry.color && !colours[entry.action]) colours[entry.action] = entry.color;
  }
  return { palette: defaults.row.palette, colours };
}

/** `quickActions` with every surface in the colour style `palette`, each action in its colour of `colours`. */
export function withButtonColours(quickActions, { palette, colours }) {
  const normalized = normalizeQuickActions(quickActions);
  return normalizeQuickActions({
    ...normalized,
    defaults: Object.fromEntries(QUICK_ACTION_SURFACES.map((surface) => [surface, {
      ...normalized.defaults[surface],
      palette,
      entries: normalized.defaults[surface].entries.map(({ color, ...entry }) => (colours[entry.action] ? { ...entry, color: colours[entry.action] } : entry)),
    }])),
  });
}

const PLAIN = { palette: 'neutral', colours: {} };
const buttonsOnly = (quickActions) => JSON.stringify(withButtonColours(quickActions, PLAIN).defaults);

/** The preset whose buttons All views shows, whatever their colours (the tip sets those apart), or null. */
function presetOf(quickActions) {
  const mine = buttonsOnly(quickActions);
  return QUICK_ACTION_PRESETS.find(({ id }) => buttonsOnly(applyQuickActionPreset(quickActions, null, id)) === mine)?.id ?? null;
}

/** Writes All views' quick actions, one surface at a time, as Settings' editor does. */
function writeQuickActions(next) {
  for (const surface of QUICK_ACTION_SURFACES) settings().setQuickActionSurface(surface, null, next.defaults[surface]);
}

/**
 * Whether `value` of a tip's setting cannot be chosen now: folders under the
 * account (the tree) need the account list, so it is off while the switcher is
 * on, as in Settings (WorkspaceView's SidebarPartRow) and the store refuses it.
 */
export function sidebarOptionNeedsList(setting, value, accountsMode) {
  return setting === 'sidebarFolders' && (value === 'nested' || value === 'tree') && accountsMode === 'switcher';
}

// The list's layout is the Email view's: Settings turns these rows off in the Chat view.
const emailViewOnly = (_value, ctx) => (ctx.viewStyle === 'chat' ? 'tips.emailViewOnly' : null);
const plain = (key, setter) => ({
  read: (s) => s[key],
  write: (value) => settings()[setter](value),
  reset: () => settings()[setter](fresh()[key]),
});

export const TIP_SETTINGS = {
  sidebarFolders: {
    ...plain('sidebarFolders', 'setSidebarFolders'),
    refusal: (value, ctx) => (sidebarOptionNeedsList('sidebarFolders', value, ctx.accountsMode) ? 'workspace.sidebarFoldersNeedsList' : null),
  },
  layoutMode: { ...plain('layoutMode', 'setLayoutMode'), refusal: emailViewOnly },
  threadMode: plain('threadMode', 'setThreadMode'),
  // The tip offers Light and Dark; Reset goes back to the default, following the system.
  theme: {
    store: 'theme',
    read: (s) => s.theme,
    write: (value) => theme().setTheme(value),
    reset: () => theme().setTheme('system'),
  },
  palette: {
    store: 'theme',
    read: (s) => s.palette,
    write: (value) => theme().setPalette(value),
    reset: () => theme().setPalette(freshTheme().palette),
  },
  // As Settings switches it (AppIconSettings): the app's icon first, then the stored choice, so a
  // switch that fails keeps the old one. Settings offers every icon on every desktop platform.
  appIcon: {
    read: (s) => normalizeAppIcon(s.appIcon),
    write: (value) => applyAppIcon(value).then(() => settings().setAppIcon(value)),
    reset: () => {
      const initial = fresh().appIcon;
      return applyAppIcon(initial).then(() => settings().setAppIcon(initial));
    },
    errorKey: 'settings.icons.error',
  },
  // The preset whose buttons the quick actions show, whatever their colours: the colours are tip 6's
  // other group, and a preset picked here keeps them. A new install's set is the store's own reset.
  quickActionPreset: {
    read: (s) => presetOf(s.quickActions),
    write: (value) => {
      const colours = buttonColours(settings().quickActions);
      settings().applyQuickActionPreset(value);
      writeQuickActions(withButtonColours(settings().quickActions, colours));
    },
    reset: () => settings().resetQuickActions(),
  },
  // The buttons' colour style on every surface (Settings sets it per surface): Neutral, Action
  // colors, or Custom colors with each action's own (`colour(action, hex)`, the Custom card's pickers).
  quickActionPalette: {
    read: (s) => buttonColours(s.quickActions).palette,
    write: (value) => {
      const now = buttonColours(settings().quickActions);
      writeQuickActions(withButtonColours(settings().quickActions, { ...now, palette: value }));
    },
    colour: (action, hex) => {
      const now = buttonColours(settings().quickActions);
      writeQuickActions(withButtonColours(settings().quickActions, { palette: 'custom', colours: { ...now.colours, [action]: hex } }));
    },
    reset: () => {
      const initial = normalizeQuickActions(fresh().quickActions).defaults;
      const now = normalizeQuickActions(settings().quickActions).defaults;
      if (QUICK_ACTION_SURFACES.some((surface) => now[surface].palette !== initial[surface].palette)) {
        for (const surface of QUICK_ACTION_SURFACES) settings().setQuickActionStyle(surface, null, { palette: initial[surface].palette });
      }
    },
  },
  swipeLeftAction: {
    read: (s) => s.swipeLeftAction,
    write: (value) => settings().setSwipeAction('left', value),
    reset: () => settings().setSwipeAction('left', fresh().swipeLeftAction),
    refusal: (_value, ctx) => (ctx.swipes ? null : 'tips.t7.swipesOff'),
  },
  swipeRightAction: {
    read: (s) => s.swipeRightAction,
    write: (value) => settings().setSwipeAction('right', value),
    reset: () => settings().setSwipeAction('right', fresh().swipeRightAction),
    refusal: (_value, ctx) => (ctx.swipes ? null : 'tips.t7.swipesOff'),
  },
  // A delay picked over another mode starts at 3 seconds; one already set keeps its own (as the quiz).
  markAsReadMode: {
    read: (s) => s.markAsReadMode,
    write: (value) => {
      const was = settings().markAsReadMode;
      settings().setMarkAsReadMode(value);
      if (value === 'delay' && was !== 'delay') settings().setMarkAsReadDelay(3);
    },
    reset: () => {
      settings().setMarkAsReadMode(fresh().markAsReadMode);
      settings().setMarkAsReadDelay(fresh().markAsReadDelay);
    },
    hintVars: (ctx, translate) => ({ seconds: translate('common.secondCount', { count: ctx.markAsReadMode === 'delay' ? ctx.markAsReadDelay : 3 }) }),
  },
  // Undo send is the send delay (setSendDelay keeps the older undoSend* fields in step).
  sendDelay: {
    read: (s) => s.sendDelay ?? 0,
    write: (value) => settings().setSendDelay(value),
    reset: () => {
      const initial = fresh();
      settings().setSendDelay(initial.sendDelay);
      settings().setUndoSendEnabled(initial.undoSendEnabled);
      settings().setUndoSendDelay(initial.undoSendDelay);
    },
  },
  notifications: {
    read: (s) => (s.notificationSettings?.enabled === false ? 'off' : 'on'),
    write: (value) => settings().setNotificationEnabled(value === 'on'),
    reset: () => settings().setNotificationEnabled(fresh().notificationSettings.enabled),
  },
  // Only a Mac and the phone play a named sound (NotificationSettings), and only with notifications on.
  notificationSound: {
    read: (s) => normalizeNotificationSound(s.notificationSettings?.sound),
    write: (value) => settings().setNotificationSound(value),
    reset: () => settings().setNotificationSound(fresh().notificationSettings.sound),
    refusal: (_value, ctx) => (ctx.notifications ? null : 'tips.t10.soundNeedsOn'),
    available: (ctx) => ctx.isMac || !!import.meta.env.ARIA_PHONE,
  },
  emailListStyle: { ...plain('emailListStyle', 'setEmailListStyle'), refusal: emailViewOnly },
  listDensity: { ...plain('listDensity', 'setListDensity'), refusal: emailViewOnly },
  listPreviewLines: {
    ...plain('listPreviewLines', 'setListPreviewLines'),
    read: (s) => normalizeListPreviewLines(s.listPreviewLines),
    refusal: emailViewOnly,
  },
  // Automatic backup and how often, as one choice. A schedule needs Premium: a free user's pick is
  // remembered (`pendingBackupSchedule`) and read back as the choice, and the settings store switches
  // it on once billing reports Premium (tip 12 sells the plans in place). Off for a free user whatever
  // else is saved, as the Schedule page's switch reads.
  backupSchedule: {
    read: (s) => (hasPremiumAccess(s.billingProfile)
      ? (s.backupGlobalEnabled ? s.backupGlobalConfig?.interval : 'off')
      : (s.pendingBackupSchedule || 'off')),
    write: (value) => {
      if (!hasPremiumAccess(settings().billingProfile)) return settings().setPendingBackupSchedule(value === 'off' ? null : value);
      if (value === 'off') return settings().setBackupGlobalEnabled(false);
      settings().setBackupGlobalConfig({ interval: value });
      settings().setBackupGlobalEnabled(true);
      return undefined;
    },
    reset: () => {
      settings().setPendingBackupSchedule(null);
      settings().setBackupGlobalEnabled(fresh().backupGlobalEnabled);
      settings().setBackupGlobalConfig(fresh().backupGlobalConfig);
    },
  },
  // Lesson 13: how long deleted emails are kept on this computer (Settings > Storage > Deleted
  // emails writes the same field) and what opens after a delete (Settings offers the unread ones too).
  deletedRetentionDays: { ...plain('deletedRetentionDays', 'setDeletedRetentionDays'), read: (s) => s.deletedRetentionDays ?? 1 },
  afterDeleteSelect: plain('afterDeleteSelect', 'setAfterDeleteSelect'),
  // Lesson 14: the single-key shortcuts on or off.
  keyboardShortcutsEnabled: plain('keyboardShortcutsEnabled', 'setKeyboardShortcutsEnabled'),
  // Lesson 17: the search index reads attachments, and on a Mac the text in images. Both work only
  // with Premium (useSearchIndexConfig), but a free user's choice is kept, as Settings keeps it:
  // the lesson reads it as a pick that waits for Premium (`premium.pendingSetting`).
  searchIndexAttachments: plain('searchIndexAttachments', 'setSearchIndexAttachments'),
  searchIndexImageText: {
    ...plain('searchIndexImageText', 'setSearchIndexImageText'),
    refusal: (value, ctx) => (value === true && !ctx.searchIndexAttachments ? 'tips.t17.imageNeedsAttachments' : null),
    available: (ctx) => ctx.isMac,
  },
  // Lesson 18: the list or the Explorer, and how deep the Explorer's dates go (Email view only).
  emailListView: { ...plain('emailListView', 'setEmailListView'), refusal: emailViewOnly },
  explorerDateDepth: { ...plain('explorerDateDepth', 'setExplorerDateDepth'), refusal: emailViewOnly },
  // Lesson 19: the Views section of the sidebar, shown or hidden (a new install hides it).
  sidebarViews: {
    read: (s) => (normalizeSidebarHidden(s.sidebarHidden).views ? 'hide' : 'show'),
    write: (value) => settings().setSidebarHidden('views', value === 'hide'),
    reset: () => settings().setSidebarHidden('views', NEW_INSTALL_SIDEBAR_HIDDEN.views),
  },
  // Lesson 22: how a group's row looks in the sidebar.
  sidebarGroupStyle: plain('sidebarGroupStyle', 'setSidebarGroupStyle'),
  // Lesson 24: ask before a flagged link opens, block tracking pixels, hold images from the web.
  linkSafetyClickConfirm: plain('linkSafetyClickConfirm', 'setLinkSafetyClickConfirm'),
  // Blocking runs only with Premium and the store refuses a free user's switch (as Settings shows a
  // lock): read as it works now, and Block is off for a free user, its plans under the options.
  trackerBlockingEnabled: {
    read: (s) => isTrackerBlockingActive(s),
    write: (value) => settings().setTrackerBlockingEnabled(value),
    reset: () => settings().setTrackerBlockingEnabled(fresh().trackerBlockingEnabled),
    refusal: (value, ctx) => (value === true && !ctx.premium ? 'tips.t24.blockNeedsPremium' : null),
  },
  holdExternalContent: plain('holdExternalContent', 'setHoldExternalContent'),
};

/** The current value of one tip setting, kept up to date. */
export function useTipValue(setting) {
  const entry = TIP_SETTINGS[setting];
  const fromSettings = useSettingsStore((s) => (entry.store === 'theme' ? null : entry.read(s)));
  const fromTheme = useThemeStore((s) => (entry.store === 'theme' ? entry.read(s) : null));
  return entry.store === 'theme' ? fromTheme : fromSettings;
}

/** What the refusals, hints and samples read besides the setting itself. */
export function useTipContext() {
  const viewStyle = useSettingsStore((s) => s.viewStyle);
  const accountsMode = useSettingsStore((s) => (s.sidebarAccounts === 'switcher' ? 'switcher' : 'list'));
  const swipes = useSettingsStore((s) => s.trackpadSwipeEnabled !== false);
  const notifications = useSettingsStore((s) => s.notificationSettings?.enabled !== false);
  const premium = useSettingsStore((s) => hasPremiumAccess(s.billingProfile));
  const markAsReadMode = useSettingsStore((s) => s.markAsReadMode);
  const markAsReadDelay = useSettingsStore((s) => s.markAsReadDelay);
  const emailListStyle = useSettingsStore((s) => s.emailListStyle);
  const listDensity = useSettingsStore((s) => s.listDensity);
  const listPreviewLines = useSettingsStore((s) => normalizeListPreviewLines(s.listPreviewLines));
  const quickActions = useSettingsStore((s) => s.quickActions);
  const layoutMode = useSettingsStore((s) => s.layoutMode);
  const threadMode = useSettingsStore((s) => s.threadMode);
  const searchIndexAttachments = useSettingsStore((s) => !!s.searchIndexAttachments);
  const currentTheme = useThemeStore((s) => s.theme);
  const palette = useThemeStore((s) => s.palette);
  // Custom colours change while the palette stays `custom`: the samples rebuild on them too.
  const customKey = useThemeStore((s) => (s.palette === 'custom' ? s.customPalette : null));
  // Read at render, not at import: jsdom has no platform (as NotificationSettings).
  const isMac = typeof navigator !== 'undefined' && !!navigator.platform?.startsWith('Mac');
  return useMemo(() => ({
    viewStyle, accountsMode, swipes, notifications, premium, markAsReadMode, markAsReadDelay,
    emailListStyle, listDensity, listPreviewLines, quickActions, layoutMode, threadMode, theme: currentTheme, palette, customKey, isMac,
    searchIndexAttachments,
  }), [viewStyle, accountsMode, swipes, notifications, premium, markAsReadMode, markAsReadDelay,
    emailListStyle, listDensity, listPreviewLines, quickActions, layoutMode, threadMode, currentTheme, palette, customKey, isMac,
    searchIndexAttachments]);
}
