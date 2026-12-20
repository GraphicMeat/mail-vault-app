import React from 'react';
import { useSettingsStore, normalizeListPreviewLines, getAccountColor } from '../../stores/settingsStore';
import { PREVIEW_ACCOUNTS } from '../../data/previewMail';
import { SampleConversation } from '../ui/SampleConversation';
import { IS_LINUX } from '../../utils/menuBar';
import { WORKSPACE_ROWS, WorkspaceView } from './views/WorkspaceView';
import { DesktopViewEnv } from './DesktopViewEnv';

// Only desktop schedules produce a backup status. The File/Logs menu is Linux-only.
const only = rows => rows.filter(key => {
  if (key === 'showMenuBar') return !import.meta.env.ARIA_PHONE && IS_LINUX;
  if (key === 'sidebarBackupStatusLocation') return !import.meta.env.ARIA_PHONE;
  return true;
});
const setterOf = key => `set${key[0].toUpperCase()}${key.slice(1)}`;

/** Desktop's container: the settings store over WorkspaceView; `rows`: the page's rows (all by default). */
export function WorkspaceSettings({ windowIsNarrow, rows = WORKSPACE_ROWS }) {
  const settings = useSettingsStore();
  const values = { ...settings, listPreviewLines: normalizeListPreviewLines(settings.listPreviewLines) };
  return (
    <DesktopViewEnv>
      <WorkspaceView values={values} onChange={(key, value) => settings[setterOf(key)](value)} rows={only(rows)}
        windowIsNarrow={windowIsNarrow}
        preview={{ accounts: PREVIEW_ACCOUNTS, accountColor: account => getAccountColor({}, account), chatSample: <SampleConversation compact /> }} />
    </DesktopViewEnv>
  );
}
