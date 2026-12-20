import React, { useRef, useState } from 'react';
import { QrCode } from 'lucide-react';
import { useT, getLocale } from '../../i18n';
import { Button } from '../../components/ui/Button';
import { Sheet } from './Sheet';
import './mobileImport.css';

const Scanner = React.lazy(() => import('../../mobile/ImportFromDesktop'));

// The engine owns setup frames and credential storage. Refresh the shared workspace
// only after import succeeds, including when the user closes the result sheet.
export function MobileImport({ onAdded }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const busy = useRef(false);
  const added = useRef(false);
  const finish = () => {
    if (busy.current) return;
    setOpen(false);
    if (added.current) onAdded?.();
    added.current = false;
  };
  async function receive(request) {
    if (busy.current) return { ok: false, code: 'INTERNAL' };
    busy.current = true;
    try {
      const { useMobileStore } = await import('../../mobile/store');
      const { reloadAccounts } = await import('../../preview/workspace');
      const reply = await useMobileStore.getState().importFromDesktop(request);
      if (!reply.ok) return reply;
      added.current = reply.imported.length > 0;
      const first = useMobileStore.getState().accounts.find(a => a.email === reply.imported[0]);
      // A refresh failure cannot undo an already committed import.
      try {
        if (added.current || reply.existing.length) await reloadAccounts(first?.id);
        if (reply.settingsApplied) {
          const { useSettingsStore } = await import('../../stores/settingsStore');
          const { useThemeStore } = await import('../../stores/themeStore');
          const { hydratePhone } = await import('../../preview/storage');
          const { setLocale } = await import('../../i18n');
          const saved = await hydratePhone();
          await Promise.all([useSettingsStore.persist.rehydrate(), useThemeStore.persist.rehydrate()]);
          if (saved.language) await setLocale(saved.language);
        }
      } catch (error) {
        window.dispatchEvent(new CustomEvent('aria-phone-error', { detail: error.message }));
      }
      return reply;
    } finally { busy.current = false; }
  }
  return (
    <div className="col-span-full my-2">
      <Button size="touch" onClick={() => setOpen(true)}>
        <QrCode size={18} aria-hidden="true" />
        {t('mobile.import.entry')}
      </Button>
      {open && (
        <Sheet title={t('mobile.import.entry')} onClose={finish}>
          <div className="mail-mobile-import">
            <React.Suspense fallback={<p role="status">{t('mobile.import.entry')}…</p>}>
              <Scanner translate={t} language={getLocale()} onImport={receive} onDone={finish} />
            </React.Suspense>
          </div>
        </Sheet>
      )}
    </div>
  );
}
