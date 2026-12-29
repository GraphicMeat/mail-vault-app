import React, { useMemo, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { Sheet } from '../../ui/mail/Sheet';
import { useT } from '../../i18n/index.js';
import { Private } from '../privacy/Private';
import { ScanStep } from '../../mobile/ScanStep';
import { SETTINGS_MAGIC } from '../../mobile/qrFrames';
import { createWebcam } from '../../services/webcamQr';
import { applySettingsCode, openSettingsCode, reviewSettings } from '../../services/workflows/copySettings';
import { transferErrorKey, TRANSFER_PASSWORD_MIN } from '../../services/transfer/transferErrors';
import { TRANSFER_INPUT } from './transferStyles';
import '../../ui/mail/mobileImport.css';

const PHONE = import.meta.env.ARIA_PHONE;
const reloadPage = () => window.location.reload();

function PartLabel({ part }) {
  const t = useT();
  const values = { count: part.count };
  switch (part.id) {
    case 'templates': return t('settings.copySettings.part.templates', values);
    case 'signatures': return t('settings.copySettings.part.signatures', values);
    case 'views': return t('settings.copySettings.part.views', values);
    case 'contacts': return t('settings.copySettings.part.contacts', values);
    case 'accounts': return t('settings.copySettings.part.accounts', values);
    default: return t('settings.copySettings.part.app');
  }
}

function Effect({ part }) {
  const t = useT();
  if (part.replaces === true) return t('settings.copySettings.replacesApp');
  if (!part.replaces.length) return t('settings.copySettings.adds');
  return <>{t('settings.copySettings.replaces')} <Private kind="email">{part.replaces.join(', ')}</Private></>;
}

/**
 * Settings from another device: scan its code, enter its password, see what each part would add or
 * replace here, and copy the chosen parts. The page reloads after, as after an account import.
 * Rendered by App.jsx in the main window only (components/transfer/ImportModal.jsx says why).
 */
export function SettingsScanModal({ accounts, onClose, reload = reloadPage, webcam }) {
  const t = useT();
  const camera = useMemo(() => (PHONE ? null : webcam || createWebcam()), []);
  const [frames, setFrames] = useState(null);
  const [password, setPassword] = useState('');
  const [bundle, setBundle] = useState(null);
  const [chosen, setChosen] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const running = useRef(false);
  const review = useMemo(() => bundle && reviewSettings(bundle, accounts), [bundle]);

  const guard = async work => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try { await work(); } finally { running.current = false; setBusy(false); }
  };

  const unlock = event => {
    event.preventDefault();
    return guard(async () => {
      try {
        const opened = await openSettingsCode({ password, frames });
        setPassword('');
        setChosen(reviewSettings(opened, accounts).parts.map(part => part.id));
        setBundle(opened);
      } catch (err) {
        setError(String(err?.message ?? err).startsWith('E_TRANSFER_DECRYPT') ? { key: 'mobile.import.badPassword' } : transferErrorKey(err));
      }
    });
  };

  const copy = () => guard(async () => {
    try {
      setResult(await applySettingsCode(bundle, { chosen, accounts }));
    } catch (err) {
      setError(transferErrorKey(err));
    }
  });

  const toggle = id => setChosen(ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]));
  // Once copied, every way out shows the new settings.
  const close = result ? reload : busy ? () => {} : onClose;
  const again = () => { setFrames(null); setError(null); setPassword(''); };
  const size = PHONE ? 'touch' : 'sm';
  const row = 'flex flex-wrap justify-end gap-2';

  let body;
  if (result) {
    body = (
      <>
        <p role="status" className="text-sm text-mail-text">{t('settings.copySettings.done')}</p>
        {result.settingsError && <Warning text={t('settings.copySettings.warnSettings')} />}
        {result.aiKeyError && <Warning text={t('settings.transfer.warnings.aiKey')} />}
        {result.contactsError && <Warning text={t('settings.transfer.warnings.contacts')} />}
        <div className={row}><Button variant="primary" size={size} data-autofocus onClick={reload}>{t('common.done')}</Button></div>
      </>
    );
  } else if (review) {
    body = (
      <>
        {review.parts.length ? (
          <fieldset className="min-w-0" disabled={busy}>
            <legend className="text-sm text-mail-text-muted mb-3">{t('settings.copySettings.choose')}</legend>
            <div className="space-y-3">
              {review.parts.map(part => (
                <label key={part.id} className="flex items-start gap-2.5 text-sm text-mail-text">
                  <input type="checkbox" style={{ width: 'auto', minHeight: 0 }} className="accent-mail-accent mt-1 flex-shrink-0" checked={chosen.includes(part.id)} onChange={() => toggle(part.id)} />
                  <span className="min-w-0">
                    <PartLabel part={part} />
                    <span className="block text-xs text-mail-text-muted break-words"><Effect part={part} /></span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : <p role="status" className="text-sm text-mail-text">{t('settings.copySettings.nothing')}</p>}
        {review.missing.length > 0 && (
          <p className="text-xs text-mail-text-muted break-words">
            {t('settings.copySettings.missing')} <Private kind="email">{review.missing.join(', ')}</Private>
          </p>
        )}
        {error && <p role="alert" className="text-sm text-mail-danger">{t(error.key, error.values)}</p>}
        <div className={row}>
          <Button variant="ghost" size={size} onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
          <Button variant="primary" size={size} onClick={copy} loading={busy} disabled={busy || !chosen.length}>{t('settings.copySettings.copy')}</Button>
        </div>
      </>
    );
  } else if (frames) {
    body = (
      <form className="space-y-4" onSubmit={unlock} noValidate>
        <div>
          <label htmlFor="settings-scan-password" className="block text-sm text-mail-text-muted mb-1">{t('settings.copySettings.enterPassword')}</label>
          <input id="settings-scan-password" type="password" autoComplete="off" data-autofocus data-initial-focus className={TRANSFER_INPUT}
            value={password} disabled={busy} onChange={e => setPassword(e.target.value)} />
        </div>
        {error && <p role="alert" className="text-sm text-mail-danger">{t(error.key, error.values)}</p>}
        <div className={row}>
          <Button variant="ghost" size={size} onClick={again} disabled={busy}>{t('mobile.import.scanAgain')}</Button>
          <Button variant="primary" size={size} type="submit" loading={busy} disabled={busy || [...password].length < TRANSFER_PASSWORD_MIN}>{t('common.continue')}</Button>
        </div>
      </form>
    );
  } else {
    body = (
      <ScanStep label={t} webcam={camera} magic={SETTINGS_MAGIC} prompt={t('settings.copySettings.scanning')}
        foreignText={t('settings.copySettings.otherCode')} onFrames={setFrames} onCancel={onClose} />
    );
  }

  const title = t('settings.copySettings.title');
  const content = <div className="mail-mobile-import space-y-4">{body}</div>;
  return PHONE
    ? <Sheet title={title} onClose={close}>{content}</Sheet>
    : <Dialog open panelClassName="account-transfer-window" onClose={close} dismissable={!busy} portal title={title}>{content}</Dialog>;
}

function Warning({ text }) {
  return (
    <p className="flex items-start gap-2 text-sm text-mail-text">
      <AlertTriangle size={14} aria-hidden="true" className="text-mail-warning flex-shrink-0 mt-0.5" />{text}
    </p>
  );
}
