import React from 'react';
import { Button } from '../ui/Button';
import { SettingRow } from '../ui/SettingRow';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { useSettingsStore } from '../../stores/settingsStore';
import { isGoogleAccount } from '../../services/aiClient';
import { useT } from '../../i18n/index.js';

/** What an account's backup keeps, and where: `backupModes`, read by the daemon at the start of a run. */
export default function BackupMode({ account, hasFolder, onChooseFolder }) {
  const t = useT();
  const mode = useSettingsStore(s => s.backupModes?.[account.id]) || {};
  const setBackupMode = useSettingsStore(s => s.setBackupMode);
  const hoards = useSettingsStore(s => (s.fetchModes?.[account.id] || s.fetchMode) === 'hoarder');
  const gmail = isGoogleAccount(account);
  const save = patch => setBackupMode(account.id, patch);
  const row = (key, active, onClick, disabled) => (
    <SettingRow label={t(`settings.backup.mode.${key}`)} description={t(`settings.backup.mode.${key}Hint`)}>
      <ToggleSwitch label={t(`settings.backup.mode.${key}`)} active={!!active} onClick={onClick} disabled={disabled} testId={`backup-mode-${key}`} />
    </SettingRow>
  );
  return (
    <div data-testid="backup-mode" className="space-y-3 pt-3 border-t border-mail-border">
      <div>
        <div className="text-sm font-semibold text-mail-text">{t('settings.backup.mode.title')}</div>
        <div className="text-xs text-mail-text-muted">{t('settings.backup.mode.next')}</div>
      </div>
      {/* An archive holds each email once, so on Gmail it is All Mail. */}
      {gmail && row('allMail', mode.onlyAllMail, () => save({ onlyAllMail: !mode.onlyAllMail }), mode.archive)}
      {gmail && mode.onlyAllMail && row('junk', mode.junk, () => save({ junk: !mode.junk }))}
      {row('archive', mode.archive, () => save(mode.archive ? { archive: false, freeUp: false } : { archive: true, ...(gmail && { onlyAllMail: true }) }),
        !mode.archive && !hasFolder)}
      {!hasFolder && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-mail-text-muted">
          <span>{t('settings.backup.mode.needsFolder')}</span>
          {onChooseFolder && <Button variant="accentTint" size="sm" className="text-xs" onClick={onChooseFolder}>{t('settings.backup.config.chooseFolder')}</Button>}
        </div>
      )}
      {mode.archive && row('freeUp', mode.freeUp, () => save({ freeUp: !mode.freeUp }))}
      {mode.archive && mode.freeUp && hoards && <p className="text-xs text-mail-warning">{t('settings.backup.mode.hoards', { mode: t('settings.storage.modeHoarder') })}</p>}
    </div>
  );
}
