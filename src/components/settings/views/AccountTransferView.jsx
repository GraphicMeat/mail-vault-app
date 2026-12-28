import React from 'react';
import { Button } from '../../ui/Button';
import { SettingsCard } from '../../ui/SettingsForm';
import { useT } from './viewContext';

/**
 * "Set up the mobile app", "Copy settings to another device" and "Move to another computer": on desktop the
 * Devices tab of Settings > Accounts (`page`, one card each), on the phone
 * under its account list; each button shows only with its handler.
 * On desktop every action opens its modal in the MAIN window (App.jsx,
 * components/transfer/): a detached Settings window cannot write settings to
 * disk, and its keychain cache is not the one that must see the result. The
 * phone copies settings both ways like the computer, but has Export only of the accounts (its transfer page); it brings accounts in by QR code.
 */
export function AccountTransferView({ accounts, onSetupPhone, onShowSettingsCode, onScanSettingsCode, onExportAccounts, onImportAccounts, page = false }) {
  const t = useT();
  if (page) return (
    <>
      {onSetupPhone && (
        <SettingsCard title={t('settings.phoneSetup.title')}>
          <p className="text-sm text-mail-text-muted mt-2 mb-4">{t('settings.phoneSetup.description')}</p>
          <Button size="sm" onClick={onSetupPhone} disabled={!accounts.length}>{t('settings.phoneSetup.show')}</Button>
        </SettingsCard>
      )}
      {onShowSettingsCode && (
        <SettingsCard title={t('settings.copySettings.title')}>
          <p className="text-sm text-mail-text-muted mt-2 mb-4">{t('settings.copySettings.description')}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={onShowSettingsCode} disabled={!accounts.length}>{t('settings.copySettings.show')}</Button>
            <Button size="sm" onClick={onScanSettingsCode} disabled={!accounts.length}>{t('settings.copySettings.scan')}</Button>
          </div>
        </SettingsCard>
      )}
      <SettingsCard title={t('settings.transfer.title')}>
        <p className="text-sm text-mail-text-muted mt-2 mb-4">{t('settings.transfer.description')}</p>
        <div className="flex flex-wrap gap-2">
          {onExportAccounts && <Button size="sm" onClick={onExportAccounts} disabled={!accounts.length}>{t('settings.transfer.export')}</Button>}
          {onImportAccounts && <Button size="sm" onClick={onImportAccounts}>{t('settings.transfer.import')}</Button>}
        </div>
      </SettingsCard>
    </>
  );
  return (
    <>
      {onSetupPhone && (
        <div className="mt-6 pt-4 border-t border-mail-border">
          <div className="text-sm font-medium text-mail-text-muted mb-1">{t('settings.phoneSetup.title')}</div>
          <p className="text-xs text-mail-text-muted mb-3">{t('settings.phoneSetup.description')}</p>
          <Button size="sm" onClick={onSetupPhone} disabled={!accounts.length}>{t('settings.phoneSetup.show')}</Button>
        </div>
      )}
      <div className="mt-6 pt-4 border-t border-mail-border">
        <div className="text-sm font-medium text-mail-text-muted mb-1">{t('settings.transfer.title')}</div>
        <p className="text-xs text-mail-text-muted mb-3">{t('settings.transfer.description')}</p>
        <div className="flex flex-wrap gap-2">
          {onExportAccounts && <Button size="sm" onClick={onExportAccounts} disabled={!accounts.length}>{t('settings.transfer.export')}</Button>}
          {onImportAccounts && <Button size="sm" onClick={onImportAccounts}>{t('settings.transfer.import')}</Button>}
        </div>
      </div>
    </>
  );
}
