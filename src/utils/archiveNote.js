import { t } from '../i18n/index.js';
import { useSettingsStore } from '../stores/settingsStore';

/** `text` of a "Delete everywhere" question, and that an account in archive mode keeps its copy. */
export const withArchiveNote = text => (Object.values(useSettingsStore.getState().backupModes || {}).some(mode => mode?.archive)
  ? `${text} ${t('records.staysOnDrive')}` : text);
