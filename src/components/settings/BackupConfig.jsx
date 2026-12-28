import { Button } from '../ui/Button';
import React, { useEffect } from 'react';
import { useSettingsStore } from '../../stores/settingsStore';
import { AlertCircle, HardDrive, Lock } from 'lucide-react';
import { IS_APPSTORE_BUILD } from '../../utils/buildFlags';
import MailStorageLocation from './MailStorageLocation';
import BackupLocationPicker from './BackupLocationPicker';
import { useDrivePremiumLocked } from '../../hooks/useBackupsEntitled';
import { usePremiumPriceBlurb } from '../../hooks/usePremiumPricing.js';
import { useT } from '../../i18n/index.js';
import { T } from '../../i18n/T.jsx';


export default function BackupConfig({ onUpgrade }) {
  const t = useT();
  const driveLocked = useDrivePremiumLocked();
  const priceBlurb = usePremiumPriceBlurb();
  const setBackupCustomPath = useSettingsStore(s => s.setBackupCustomPath);
  const externalBackupLocation = useSettingsStore(s => s.externalBackupLocation);
  const setExternalBackupLocation = useSettingsStore(s => s.setExternalBackupLocation);

  // Migrate a legacy raw backup path on mount. The default path, the saved
  // external location and its write check live in BackupLocationPicker.
  useEffect(() => {
    const inv = window.__TAURI__?.core?.invoke;
    if (!inv) return;
    const legacy = useSettingsStore.getState().backupCustomPath;
    if (legacy) {
      inv('backup_migrate_legacy_path', { legacyPath: legacy }).then(loc => {
        setExternalBackupLocation(loc);
        if (loc.status === 'ready') setBackupCustomPath(null);
      }).catch(() => {});
    }
  }, []);

  // Forgetting the drive is always allowed, Premium or not.
  const handleRemoveDrive = async () => {
    try {
      const inv = window.__TAURI__?.core?.invoke;
      if (inv) await inv('backup_clear_external_location');
      setExternalBackupLocation(null);
      setBackupCustomPath(null);
    } catch { /* ignore */ }
  };

  return (
    <div className="space-y-6">
      {/* Moving the store off the app container needs the sidecar daemon to hold
          its own security-scoped access — unverified under the App Store sandbox,
          so relocation is Developer ID / Linux only. Showing and opening the
          folder is safe everywhere, so MAS gets the read-only card. */}
      <MailStorageLocation readOnly={IS_APPSTORE_BUILD} />

      <div className="settings-section space-y-4">
        <h4 className="font-semibold text-mail-text flex items-center gap-2">
          <HardDrive size={18} className="text-mail-accent-text" />
          {t('settings.backup.config.scopeStorageHeading')}
        </h4>

        <p className="text-sm text-mail-text-muted">{t('settings.backup.config.scopeIntro')}</p>

        {/* Explanation */}
        <div className="bg-mail-bg rounded-lg p-3">
          <p className="text-xs text-mail-text-muted">
            {t('settings.backup.config.allEmailsSelectedFoldersMail')}
          </p>
          <p className="text-xs text-mail-text-muted mt-1">
            {t('settings.backup.config.backupsIncrementalOnlyNewEmails')}
          </p>
        </div>

        {/* External backup location */}
        <div>
          <label className="text-xs text-mail-text-muted mb-1 block">{t('settings.backup.config.storageLabel')}</label>
          <p className="text-xs text-mail-text-muted mb-2">
            <T k="settings.backup.config.workingCopyPlusExternalCopy"
               parts={[(s) => <strong>{s}</strong>]} />
          </p>
          <p className="text-xs text-mail-text-muted mb-2">{t('settings.backup.config.storageHint')}</p>
          {driveLocked ? (
            <DrivePremiumPanel
              location={externalBackupLocation}
              priceBlurb={priceBlurb}
              onUpgrade={onUpgrade}
              onRemove={handleRemoveDrive}
            />
          ) : <BackupLocationPicker />}

          {driveLocked ? null : externalBackupLocation?.status === 'ready' ? (
            <div className="mt-2 space-y-1">
              <p className="text-xs text-mail-success">
                {t('settings.backup.config.secondCopyActivePlainEml')}
              </p>
              <p className="text-xs text-mail-text-muted">
                {t('settings.backup.config.structure')} <code className="text-mail-text">{externalBackupLocation.displayPath}/email@address/INBOX/cur/1234:2,S.eml</code>
              </p>
              <p className="text-xs text-mail-text-muted">
                {t('settings.backup.config.driveDisconnectedCatchesUp')}
              </p>
            </div>
          ) : !externalBackupLocation ? (
            <div className="mt-2 flex items-start gap-2 bg-mail-warning/10 border border-mail-warning/30 rounded-lg p-2">
              <AlertCircle size={14} className="text-mail-warning flex-shrink-0 mt-0.5" />
              <p className="text-xs text-mail-warning">
                {t('settings.backup.config.oneCopyOnlyChooseExternal')}
              </p>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Backup to another drive without Premium (direct build). With no drive set it
 * is the Premium upsell; with one set the drive stays visible, says copies are
 * paused and everything on it is kept, and can still be removed.
 */
function DrivePremiumPanel({ location, priceBlurb, onUpgrade, onRemove }) {
  const t = useT();
  const upsell = (
    <>
      {priceBlurb && <p className="text-xs text-mail-text-muted">{priceBlurb}</p>}
      {onUpgrade && (
        <Button variant="primary" size="sm" pill className="text-xs font-semibold" onClick={onUpgrade}>
          {t('common.upgrade')}
        </Button>
      )}
    </>
  );
  if (location) {
    return (
      <div data-testid="backup-drive-paused" className="space-y-2 bg-mail-bg border border-mail-border rounded-lg p-3">
        <div className="flex items-center gap-2">
          <div className="flex-1 text-xs text-mail-text font-mono truncate">{location.displayPath}</div>
          <Button variant="ghost" size="xs" className="text-xs py-1" onClick={onRemove}>
            {t('settings.backup.config.removeExternalBackupLocation')}
          </Button>
        </div>
        <p className="text-xs text-mail-text-muted">{t('settings.backup.config.externalPausedFree')}</p>
        {upsell}
      </div>
    );
  }
  return (
    <div data-testid="backup-drive-locked" className="space-y-2 bg-mail-bg border border-mail-border rounded-lg p-3">
      <p className="text-sm font-semibold text-mail-text flex items-center gap-2">
        <Lock size={14} className="text-mail-accent-text" />
        {t('common.premiumFeature')}
      </p>
      <p className="text-xs text-mail-text-muted">{t('premium.externalBackup.blurb')}</p>
      {upsell}
    </div>
  );
}
