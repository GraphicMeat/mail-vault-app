// What each setting a customization tip offers is, to the tip (src/data/tips.js
// `groups[].setting`): how to read it from its store (`read`, in the options'
// terms; `store: 'theme'` reads the theme store), how to set it (`write`, the
// store's own setters), how Reset puts it back to a new install's (`reset`),
// and when the app would refuse an option now (`refusal(value, ctx)`: the
// catalog key of why, or null). `available(ctx)`: whether the group shows here.
// A `write` (and `reset`) may answer with a promise: the setting is set when it
// settles, and `errorKey` says so when it fails.
import { useMemo } from 'react';
import { hasPremiumAccess, normalizeListPreviewLines, useSettingsStore } from '../../stores/settingsStore';
import { useThemeStore } from '../../stores/themeStore';
import { activeQuickActionPreset } from '../../utils/quickActionPresets';
import { normalizeNotificationSound } from '../../utils/notificationSounds';
import { applyAppIcon, normalizeAppIcon } from '../../utils/appIcon';

const settings = () => useSettingsStore.getState();
const theme = () => useThemeStore.getState();
const fresh = () => useSettingsStore.getInitialState();
const freshTheme = () => useThemeStore.getInitialState();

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
  // Light and dark only: the desktop theme has no "follow the system" (setTheme refuses it).
  theme: {
    store: 'theme',
    read: (s) => s.theme,
    write: (value) => theme().setTheme(value),
    reset: () => theme().setTheme(freshTheme().theme),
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
  // The preset the quick actions show exactly; a new install's set is the store's own reset.
  quickActionPreset: {
    read: (s) => activeQuickActionPreset(s.quickActions),
    write: (value) => settings().applyQuickActionPreset(value),
    reset: () => settings().resetQuickActions(),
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
  // Only a Mac names a sound (NotificationSettings), and only with notifications on.
  notificationSound: {
    read: (s) => normalizeNotificationSound(s.notificationSettings?.sound),
    write: (value) => settings().setNotificationSound(value),
    reset: () => settings().setNotificationSound(fresh().notificationSettings.sound),
    refusal: (_value, ctx) => (ctx.notifications ? null : 'tips.t10.soundNeedsOn'),
    available: (ctx) => ctx.isMac,
  },
  emailListStyle: { ...plain('emailListStyle', 'setEmailListStyle'), refusal: emailViewOnly },
  listDensity: { ...plain('listDensity', 'setListDensity'), refusal: emailViewOnly },
  listPreviewLines: {
    ...plain('listPreviewLines', 'setListPreviewLines'),
    read: (s) => normalizeListPreviewLines(s.listPreviewLines),
    refusal: emailViewOnly,
  },
  // Automatic backup and how often, as one choice. Off for a free user whatever is saved, as the
  // Schedule page's switch reads; a schedule needs Premium.
  backupSchedule: {
    read: (s) => (hasPremiumAccess(s.billingProfile) && s.backupGlobalEnabled ? s.backupGlobalConfig?.interval : 'off'),
    write: (value) => {
      if (value === 'off') return settings().setBackupGlobalEnabled(false);
      settings().setBackupGlobalConfig({ interval: value });
      settings().setBackupGlobalEnabled(true);
    },
    reset: () => {
      settings().setBackupGlobalEnabled(fresh().backupGlobalEnabled);
      settings().setBackupGlobalConfig(fresh().backupGlobalConfig);
    },
    refusal: (value, ctx) => (value !== 'off' && !ctx.premium ? 'tips.t12.premium' : null),
  },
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
  const currentTheme = useThemeStore((s) => s.theme);
  const palette = useThemeStore((s) => s.palette);
  // Read at render, not at import: jsdom has no platform (as NotificationSettings).
  const isMac = typeof navigator !== 'undefined' && !!navigator.platform?.startsWith('Mac');
  return useMemo(() => ({
    viewStyle, accountsMode, swipes, notifications, premium, markAsReadMode, markAsReadDelay,
    emailListStyle, listDensity, listPreviewLines, quickActions, layoutMode, threadMode, theme: currentTheme, palette, isMac,
  }), [viewStyle, accountsMode, swipes, notifications, premium, markAsReadMode, markAsReadDelay,
    emailListStyle, listDensity, listPreviewLines, quickActions, layoutMode, threadMode, currentTheme, palette, isMac]);
}
