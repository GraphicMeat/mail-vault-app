import React, { useState, useEffect } from 'react';
import BackupRestore from './BackupRestore';
import BackupConfig from './BackupConfig';
import BackupSchedule from './BackupSchedule';
import AbdSection from './abd/AbdSection';
import { SettingsTabs } from '../ui/SettingsTabs';
import { t, useT } from '../../i18n/index.js';

const backupSubTabs = () => ([
  { id: 'config', label: t('settings.backup.backupSettings') },
  { id: 'schedule', label: t('settings.backup.backupSchedule') },
  { id: 'abd', label: t('settings.backup.abd.tab') },
  // The id stays `restore`: search results and links already name it.
  { id: 'restore', label: t('settings.backup.importExport.tab') },
]);

export default function BackupSettings({ initialAccountId = null, initialSubTab = null, onSubTabChange, onUpgrade }) {
  const t = useT();
  const [activeSubTab, setActiveSubTab] = useState(initialSubTab || (initialAccountId ? 'schedule' : 'config'));

  // A settings search result names its sub-tab; otherwise an initialAccountId
  // that arrives later opens that account's schedule.
  useEffect(() => {
    if (initialSubTab) setActiveSubTab(initialSubTab);
    else if (initialAccountId) setActiveSubTab('schedule');
  }, [initialSubTab, initialAccountId]);

  const openSubTab = value => { setActiveSubTab(value); onSubTabChange?.(value); };

  return (
    <SettingsTabs tabs={backupSubTabs()} value={activeSubTab} onChange={openSubTab}
      label={t('settings.tab.backup')}>
        {activeSubTab === 'restore' && <BackupRestore onUpgrade={onUpgrade} />}
        {activeSubTab === 'config' && <BackupConfig onUpgrade={onUpgrade} />}
        {activeSubTab === 'schedule' && (
          <BackupSchedule initialAccountId={initialAccountId} onUpgrade={onUpgrade} onChooseFolder={() => openSubTab('config')} />
        )}
        {activeSubTab === 'abd' && <AbdSection onUpgrade={onUpgrade} />}
    </SettingsTabs>
  );
}
