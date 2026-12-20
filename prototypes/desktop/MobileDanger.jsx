import React, { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '../../src/components/ui/Button';
import { useSettingsStore } from '../../src/stores/settingsStore';
import { useT } from '../../src/i18n';
import { clearOfflineCache } from './mobileOffline.js';
import { Sheet } from './Sheet';

export function MobileDanger({ accounts, onRemove }) {
  const t = useT();
  const [confirm, setConfirm] = useState(false);
  const cleared = useSettingsStore((s) => s.demoOfflineCleared);
  const close = () => setConfirm(false);
  const count = accounts.length;
  return (
    <section className="settings-section" data-testid="mobile-danger">
      <h4 className="font-semibold text-mail-danger flex items-center gap-2">
        <Trash2 size={18} />
        {t('settings.storage.dangerZone')}
      </h4>
      <p className="text-sm text-mail-text-muted mt-2 mb-4">
        These actions affect this mobile demo profile on all four layouts. Mail on the sample server stays
        intact.
      </p>
      <div className="grid gap-3">
        {cleared ? (
          <p role="status" className="text-sm text-mail-text">
            Offline mail cleared. Use Download now to restore local copies.
          </p>
        ) : (
          <Button size="touch" variant="subtle" disabled={!count} onClick={() => setConfirm(true)}>
            Clear offline mail
          </Button>
        )}
        <Button size="touch" variant="dangerTint" disabled={!count} onClick={onRemove}>
          Remove all accounts
        </Button>
      </div>
      {confirm && (
        <Sheet
          title="Clear offline mail?"
          onClose={close}
          footer={
            <>
              <button type="button" onClick={close} data-initial-focus>
                Cancel
              </button>
              <Button
                size="touch"
                variant="dangerTint"
                onClick={() => {
                  useSettingsStore.setState(clearOfflineCache(accounts));
                  close();
                }}
              >
                Clear offline mail
              </Button>
            </>
          }
        >
          <p>
            Remove downloaded messages, attachments and search data for{' '}
            {count === 1 ? 'one account' : count + ' accounts'} from this mobile profile?
          </p>
          <p className="mt-3">
            You’ll stay signed in. Server mail and settings are safe. Downloads will pause until you choose
            Download now.
          </p>
        </Sheet>
      )}
    </section>
  );
}
