import { useT } from '../../i18n';
import React, { useState, useEffect } from 'react';
import { useSettingsStore, getAccountInitial, getAccountColor } from '../../stores/settingsStore';
import { getNotificationDecisions, clearNotificationDecisions } from '../../stores/focusStore';
import { folderPickerLabels } from '../../utils/folderPickerLabels';
import { flattenMailboxes } from '../../stores/slices/unifiedHelpers';
import { isMac } from '../../utils/shortcutParts';
import { savedMailboxes } from '../../utils/quickActionFacts';
import { useAccountStore } from '../../stores/accountStore';
import { loadAccountMailboxes } from '../../services/workflows/accountMailboxes';
import { NOTIFICATION_SOUNDS, normalizeNotificationSound } from '../../utils/notificationSounds';
import { previewNotificationSound } from '../../services/api';
import { DesktopViewEnv } from './DesktopViewEnv';
import { NotificationsView } from './views/NotificationsView';
import { useViewStore } from '../../stores/viewStore';
import { viewLabel } from '../../utils/viewLabel';
import { useAccountImages } from '../../hooks/useAccountImages';

// The folders an account can notify for: its own, or until they are known the Inbox and those picked.
function folderOptions(mailboxes, picked) {
  const folders = flattenMailboxes(mailboxes).filter(folder => !folder.noselect);
  const list = folders.length ? folders : [...new Set(['INBOX', ...picked])].map(path => ({ path, name: path }));
  const names = folderPickerLabels(list);
  return list.map(({ path }) => ({ path, label: names.get(path) }));
}

/**
 * Desktop's container: the settings store over NotificationsView, with the
 * Mac's named sounds, the decision log (focusStore), backup notifications and
 * the dock badge.
 */
export function NotificationSettings({ accounts }) {
  const t = useT();
  const {
    notificationSettings,
    setNotificationEnabled,
    setNotificationShowPreview,
    setNotificationSound,
    setAccountNotificationEnabled,
    setAccountNotificationFolders,
    setAccountQuietHours,
    viewNotifications,
    setViewNotifications,
    addImportantSender,
    removeImportantSender,
    setImportantSenderThroughQuietHours,
    badgeEnabled,
    setBadgeEnabled,
    badgeMode,
    setBadgeMode,
    accountColors,
    isAccountHidden,
    getDisplayName,
    getOrderedAccounts,
    backupNotifyOnSuccess,
    backupNotifyOnFailure,
    setBackupNotifyOnSuccess,
    setBackupNotifyOnFailure,
  } = useSettingsStore();

  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [decisions, setDecisions] = useState([]);
  const supportsChime = import.meta.env.ARIA_PHONE || (typeof navigator !== 'undefined' && navigator.platform?.startsWith('Mac'));
  const selectedSound = normalizeNotificationSound(notificationSettings.sound);

  // The log is a plain in-memory ring, not a store — refresh on open and on
  // demand. // ponytail: not live-updating; good enough for a settings panel.
  const refreshDecisions = () => setDecisions(getNotificationDecisions().slice().reverse());
  useEffect(() => { refreshDecisions(); }, []);

  const previewSound = async () => {
    setPreviewing(true);
    setPreviewError(false);
    try {
      await previewNotificationSound(selectedSound);
    } catch {
      setPreviewError(true);
    } finally {
      setPreviewing(false);
    }
  };

  const views = useViewStore(state => state.views);
  const loadViews = useViewStore(state => state.loadViews);
  useEffect(() => {
    loadViews?.().catch(error => console.warn('[notifications] could not load the views:', error?.message || error));
  }, [loadViews]);

  const accountImages = useAccountImages(accounts);
  const mailState = {
    activeAccountId: useAccountStore(s => s.activeAccountId),
    mailboxes: useAccountStore(s => s.mailboxes),
    accountMailboxes: useAccountStore(s => s.accountMailboxes),
  };
  const shownAccounts = getOrderedAccounts(accounts).filter(a => !isAccountHidden(a.id)).map(account => {
    const name = getDisplayName(account.id) || account.email;
    return {
      id: account.id,
      name,
      color: getAccountColor(accountColors, account),
      initial: getAccountInitial(account, name),
      image: accountImages[account.id] || null,
      config: notificationSettings.accounts[account.id] || { enabled: true, folders: ['INBOX'] },
      folderOptions: folderOptions(savedMailboxes(mailState, account.id), notificationSettings.accounts[account.id]?.folders || []),
    };
  });

  return (
    <DesktopViewEnv>
      <NotificationsView
        copy={import.meta.env.ARIA_PHONE ? {
          enableLabel: t('mobile.settings.notifyToggle'),
          enableHint: t('mobile.settings.notifyHint'),
          soundHint: t('mobile.chime.hint'),
          badgeHint: t('mobile.settings.badgeHint'),
          badgeDescription: null,
        } : undefined}
        enabled={notificationSettings.enabled} onEnabled={setNotificationEnabled}
        showPreview={notificationSettings.showPreview} onShowPreview={setNotificationShowPreview}
        sound={supportsChime ? {
          kind: 'choice', value: selectedSound, sounds: NOTIFICATION_SOUNDS, previewing, previewError, onPreview: previewSound,
          onChange: (value) => { setNotificationSound(value); setPreviewError(false); },
        } : null}
        accounts={shownAccounts} onAccountEnabled={setAccountNotificationEnabled} onAccountExpand={id => { loadAccountMailboxes(id, { ask: true }).catch(() => {}); }}
        onAccountFolders={setAccountNotificationFolders} onAccountQuietHours={setAccountQuietHours}
        views={views.map(view => ({ id: view.id, icon: view.icon, name: viewLabel(view, t), place: viewNotifications?.[view.id] || 'both' }))}
        onViewPlace={setViewNotifications}
        importantSenders={notificationSettings.importantSenders || []} onAddSender={addImportantSender}
        onRemoveSender={removeImportantSender} onSenderThroughQuietHours={setImportantSenderThroughQuietHours}
        // The phone's background runs record no decisions, and it makes no backups.
        decisionLog={import.meta.env.ARIA_PHONE ? null : { decisions, onRefresh: refreshDecisions, onClear: () => { clearNotificationDecisions(); refreshDecisions(); } }}
        backup={import.meta.env.ARIA_PHONE ? null : { onSuccess: backupNotifyOnSuccess, onFailure: backupNotifyOnFailure, setOnSuccess: setBackupNotifyOnSuccess, setOnFailure: setBackupNotifyOnFailure }}
        // Only the Mac's dock and a phone's app icon show a number.
        badge={import.meta.env.ARIA_PHONE || isMac() ? { enabled: badgeEnabled, mode: badgeMode, onEnabled: setBadgeEnabled, onMode: setBadgeMode } : null} />
    </DesktopViewEnv>
  );
}
