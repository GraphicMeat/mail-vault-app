// Settings > Accounts > Groups on the desktop: the shared GroupsView (views/GroupsView.jsx) over
// the settings store. Deleting a group asks first; its accounts become ungrouped, no mail moves.
// Rename and delete go through services/workflows/accountGroupEdits.js, which keeps an open group
// inbox in step.
import React, { useMemo, useState } from 'react';
import { useSettingsStore, getAccountColor, getAccountInitial, AVATAR_COLORS } from '../../stores/settingsStore';
import { allGroups } from '../../services/accountGroups';
import { compareNames } from '../../utils/collation';
import { getGroupColor, groupColorKey } from '../../utils/accountAvatar';
import { useT } from '../../i18n/index.js';
import { usePrivacyActive, usePrivateAttr } from '../../hooks/usePrivacy';
import { ConfirmDialog } from '../ConfirmDialog';
import { DesktopViewEnv } from './DesktopViewEnv';
import { GroupsView } from './views/GroupsView';
import { deleteGroup, renameGroup } from '../../services/workflows/accountGroupEdits';
import '../../styles/groups-settings.css';
import { useAccountImages } from '../../hooks/useAccountImages';

function GroupsPage({ accounts }) {
  const accountImages = useAccountImages(accounts);
  const t = useT();
  const pa = usePrivateAttr();
  const maskIcons = usePrivacyActive();
  const store = useSettingsStore();
  const [deleting, setDeleting] = useState(null);
  const liveIds = useMemo(() => accounts.map(account => account.id), [accounts]);

  const rows = useMemo(() => {
    const live = Object.fromEntries(liveIds.map(id => [id, store.accountGroups[id]]));
    return allGroups(live, store.accountGroupList).map(({ name, count }) => {
      const key = groupColorKey(name);
      const members = liveIds.filter(id => groupColorKey(live[id]) === key);
      return {
        name, count, members,
        unread: members.reduce((sum, id) => sum + (store.unreadPerAccount?.[id] || 0), 0),
        color: getGroupColor(store.accountGroupColors, name),
        customColor: Object.hasOwn(store.accountGroupColors || {}, key),
        icon: store.accountGroupIcons?.[key] || null,
      };
    }).sort((a, b) => compareNames(a.name, b.name));
  }, [liveIds, store.accountGroups, store.accountGroupList, store.accountGroupColors, store.accountGroupIcons, store.unreadPerAccount]);

  const people = accounts.map(account => {
    const name = store.displayNames?.[account.id] || account.name || account.email?.split('@')[0] || '';
    return { id: account.id, name, initial: getAccountInitial(account, store.displayNames?.[account.id]), color: getAccountColor(store.accountColors, account), image: accountImages[account.id] || null };
  });

  return <>
    <GroupsView groups={rows} accounts={people} colors={AVATAR_COLORS} maskIcons={maskIcons}
      onRename={renameGroup} onCreate={store.createAccountGroup} onDelete={setDeleting}
      onIcon={store.setAccountGroupIcon} onColor={store.setAccountGroupColor} onResetColor={store.clearAccountGroupColor}
      onToggleMember={(name, accountId, member) => store.setAccountGroup(accountId, member ? name : '', liveIds)} />
    <ConfirmDialog isOpen={deleting !== null} onClose={() => setDeleting(null)} destructive
      title={t('settings.groups.deleteTitle')} description={t('settings.groups.deleteBody', { name: pa(deleting || '', 'name') })}
      confirmLabel={t('common.delete')} cancelLabel={t('common.cancel')}
      onConfirm={() => { deleteGroup(deleting); setDeleting(null); }} />
  </>;
}

export function GroupsSettings({ accounts }) {
  return <DesktopViewEnv><GroupsPage accounts={accounts} /></DesktopViewEnv>;
}
