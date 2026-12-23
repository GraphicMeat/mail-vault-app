import React from 'react';
import { useSettingsStore, normalizeListPreviewLines, getAccountColor } from '../../stores/settingsStore';
import { PREVIEW_ACCOUNTS } from '../../data/previewMail';
import { SampleConversation } from '../ui/SampleConversation';
import { IS_LINUX } from '../../utils/menuBar';
import { ACCOUNT_ROW_MARKS } from '../../utils/accountRowMarks';
import { SIDEBAR_FOLDERS } from '../../utils/sidebarLayouts';
import { WORKSPACE_ROWS, WorkspaceView } from './views/WorkspaceView';
import { DesktopViewEnv } from './DesktopViewEnv';
import { useNarrow } from '../../ui/workspace/useNarrow';

// A phone shows one pane, or two on an open foldable, whatever is set here; a tablet has the choice.
// Only desktop schedules produce a backup status. The File/Logs menu is Linux-only.
const only = (rows, narrow) => rows.filter(key => {
  if (key === 'layoutMode') return !(import.meta.env.ARIA_PHONE && narrow);
  if (key === 'showMenuBar') return !import.meta.env.ARIA_PHONE && IS_LINUX;
  if (key === 'sidebarBackupStatusLocation') return !import.meta.env.ARIA_PHONE;
  return true;
});
// A phone has no pointer to light an account with, and its engine no folder dates for Smart (folderActivity.js).
const offered = (options, not) => (import.meta.env.ARIA_PHONE ? options.filter(option => option !== not) : options);
const setterOf = key => `set${key[0].toUpperCase()}${key.slice(1)}`;

/** Desktop's container: the settings store over WorkspaceView; `rows`: the page's rows (all by default). */
export function WorkspaceSettings({ windowIsNarrow, rows = WORKSPACE_ROWS }) {
  const settings = useSettingsStore();
  const narrow = useNarrow();
  const values = { ...settings, listPreviewLines: normalizeListPreviewLines(settings.listPreviewLines) };
  return (
    <DesktopViewEnv>
      <WorkspaceView values={values} onChange={(key, value) => settings[setterOf(key)](value)} rows={only(rows, narrow)}
        windowIsNarrow={windowIsNarrow} folderModes={offered(SIDEBAR_FOLDERS, 'smart')} accountMarks={offered(ACCOUNT_ROW_MARKS, 'sidebar')}
        preview={{ accounts: PREVIEW_ACCOUNTS, accountColor: account => getAccountColor({}, account), chatSample: <SampleConversation compact /> }} />
    </DesktopViewEnv>
  );
}
