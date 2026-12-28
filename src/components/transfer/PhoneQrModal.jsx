import React, { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { useT } from '../../i18n/index.js';
import { Private } from '../privacy/Private';
import { phoneQr } from '../../services/workflows/transferAccounts';
import { settingsQr } from '../../services/workflows/copySettings';
import { transferErrorKey, TRANSFER_PASSWORD_MIN } from '../../services/transfer/transferErrors';
import { TRANSFER_INPUT } from './transferStyles';

/**
 * How long each frame of a multi-part code stays on screen. The phone's scanner plugin
 * (tauri-plugin-barcode-scanner 2.5) answers one code per scan and closes the camera, so the
 * phone reopens it for every part, about once a second. A frame period that divides that rhythm
 * (1000 ms) could keep landing on the same part; 700 ms drifts against it so every part comes
 * round. A fixed period only moves the alias points, it cannot rule them out; the "Part i of n"
 * caption shows the user it is progressing.
 */
export const PHONE_QR_FRAME_MS = 700;
/** The code hides itself after this long; showing it again needs the password. */
export const PHONE_QR_HIDE_MS = 5 * 60 * 1000;
/** A long code stays longer: hidden halfway, its parts would all have to be read again. */
const HIDE_MS_PER_PART = 8 * 1000;

function LeftOutItem({ kind }) {
  const t = useT();
  switch (kind) {
    case 'contacts': return t('settings.phoneSetup.leftOut.contacts');
    case 'pictures': return t('settings.phoneSetup.leftOut.pictures');
    case 'layout': return t('settings.phoneSetup.leftOut.layout');
    case 'templates': return t('settings.phoneSetup.leftOut.templates');
    case 'signatures': return t('settings.phoneSetup.leftOut.signatures');
    case 'tags': return t('settings.phoneSetup.leftOut.tags');
    case 'fields': return t('settings.phoneSetup.leftOut.fields');
    case 'views': return t('settings.phoneSetup.leftOut.views');
    case 'auto-tags': return t('settings.phoneSetup.leftOut.autoTags');
    default: return t('settings.phoneSetup.leftOut.settings');
  }
}

function SkipReason({ reason }) {
  const t = useT();
  switch (reason) {
    case 'no-secret': return t('settings.phoneSetup.skip.noSecret');
    case 'unsupported-provider': return t('settings.phoneSetup.skip.unsupportedProvider');
    case 'custom-oauth-client': return t('settings.phoneSetup.skip.customOauthClient');
    case 'jmap-login': return t('settings.phoneSetup.skip.jmapLogin');
    default: return t('settings.phoneSetup.skip.invalid');
  }
}

const svgSrc = svg => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

/**
 * Set up the mobile app: every account, sealed with a password the user picks
 * here, shown as a QR code the phone scans (several frames cycling once a
 * second when it does not fit one). The daemon does the mapping, the crypto
 * and the rendering (`transfer.phone_qr`). Rendered by App.jsx in the MAIN
 * window only, like ExportModal: phoneQr reads accounts through getAccounts.
 * With `settingsOf` (the accounts here) the code holds this device's settings instead, without the
 * accounts, for any other device (`transfer.settings_qr`); the phone shows that one too.
 * Mounted only while open, so closing drops the password and the code.
 */
export function PhoneQrModal({ onClose, settingsOf = null }) {
  const t = useT();
  const text = settingsOf ? {
    title: t('settings.copySettings.title'), intro: t('settings.copySettings.intro'), qrAlt: t('settings.copySettings.qrAlt'),
    warning: t('settings.copySettings.warning'), step3: t('settings.copySettings.step3'),
    step1: t('settings.copySettings.step1', { path: [t('settings.section.settings'), t('settings.tab.accounts'), t('settings.accounts.tabDevices')].join(' > ') }),
  } : {
    title: t('settings.phoneSetup.title'), intro: t('settings.phoneSetup.intro'), qrAlt: t('settings.phoneSetup.qrAlt'),
    warning: t('settings.phoneSetup.warning'), step3: t('settings.phoneSetup.step3'), step1: t('settings.phoneSetup.step1'),
  };
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [code, setCode] = useState(null); // { frames: [svg], skipped: [{ email, reason }], leftOut: [kind] }
  const [frame, setFrame] = useState(0);
  const [hidden, setHidden] = useState(false);

  const mismatch = confirm !== '' && password !== confirm;
  const ready = [...password].length >= TRANSFER_PASSWORD_MIN && password === confirm;
  const total = code?.frames.length ?? 0;
  // Read off a phone's small screen, often by a computer's camera: as wide as it goes.
  const size = settingsOf ? 360 : 280;

  useEffect(() => {
    if (total < 2) return undefined;
    const timer = setInterval(() => setFrame(i => (i + 1) % total), PHONE_QR_FRAME_MS);
    return () => clearInterval(timer);
  }, [total, code]);

  useEffect(() => {
    if (!total) return undefined;
    const timer = setTimeout(() => {
      setCode(null);
      setHidden(true);
    }, Math.max(PHONE_QR_HIDE_MS, total * HIDE_MS_PER_PART));
    return () => clearTimeout(timer);
  }, [total, code]);

  const run = async () => {
    setBusy(true);
    setError(null);
    setHidden(false);
    try {
      const reply = settingsOf ? await settingsQr({ password, accounts: settingsOf }) : await phoneQr({ password });
      setPassword('');
      setConfirm('');
      setFrame(0);
      setCode({ frames: reply?.frames || [], skipped: reply?.skipped || [], leftOut: reply?.leftOut || [] });
    } catch (err) {
      const mapped = transferErrorKey(err);
      setError(settingsOf && mapped.key === 'settings.transfer.errors.phoneTooLarge' ? { key: 'settings.copySettings.tooLarge' } : mapped);
    } finally {
      setBusy(false);
    }
  };

  const skippedList = code?.skipped.length > 0 && (
    <div>
      <p className="text-xs font-medium text-mail-text-muted mb-1">{t('settings.phoneSetup.skippedTitle')}</p>
      <ul className="space-y-1 text-xs text-mail-text-muted">
        {code.skipped.map((s, i) => (
          <li key={`${s.email}-${i}`} className="flex flex-wrap gap-x-2">
            <span className="text-mail-text"><Private kind="email">{s.email}</Private></span>
            <span><SkipReason reason={s.reason} /></span>
          </li>
        ))}
      </ul>
    </div>
  );

  const leftOutList = code?.leftOut.length > 0 && (
    <div>
      <p className="text-xs font-medium text-mail-text-muted mb-1">{t('settings.phoneSetup.leftOutTitle')}</p>
      <ul className="space-y-1 text-xs text-mail-text">
        {code.leftOut.map(kind => <li key={kind}><LeftOutItem kind={kind} /></li>)}
      </ul>
    </div>
  );

  const footer = code
    ? <div className="flex justify-end w-full"><Button variant="primary" size="sm" onClick={onClose}>{t('common.close')}</Button></div>
    : <div className="flex justify-end gap-2 w-full">
      <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
      <Button variant="primary" size="sm" onClick={run} disabled={!ready || busy} loading={busy}>
        {busy ? t('settings.transfer.encrypting') : t('settings.phoneSetup.generate')}
      </Button>
    </div>;

  return (
    <Dialog open panelClassName="account-transfer-window" closeSlot="rail-bottom" onClose={onClose} dismissable={!busy} portal title={text.title} footer={footer}>
      {code && total > 0 && <>
        <div className="flex flex-col items-center gap-2">
          {/* Always black on white: phone scanners fail on a dark-mode code. */}
          <div className="bg-white rounded-lg p-2">
            <img src={svgSrc(code.frames[frame])} alt={text.qrAlt} width={size} height={size} className="block" />
          </div>
          {total > 1 && (
            <p className="text-xs text-mail-text-muted" aria-live="off">
              {t('settings.phoneSetup.part', { index: frame + 1, total })}
            </p>
          )}
        </div>
        <ol className="list-decimal pl-5 space-y-1 text-sm text-mail-text">
          <li>{text.step1}</li>
          <li>{t('settings.phoneSetup.step2')}</li>
          <li>{text.step3}</li>
        </ol>
        <p className="flex items-start gap-2 text-xs text-mail-text-muted">
          <AlertTriangle size={14} aria-hidden="true" className="text-mail-warning flex-shrink-0 mt-0.5" />
          {text.warning}
        </p>
        {skippedList}
        {leftOutList}
      </>}
      {code && total === 0 && <>
        <p role="status" className="text-sm text-mail-text">{t('settings.phoneSetup.nothing')}</p>
        {skippedList}
      </>}
      {!code && <>
        <p className="text-sm text-mail-text-muted">{text.intro}</p>
        {hidden && <p role="status" className="text-sm text-mail-text">{t('settings.phoneSetup.hidden')}</p>}
        <div>
          <label htmlFor="phone-qr-password" className="block text-xs text-mail-text-muted mb-1">{t('settings.transfer.password')}</label>
          <input id="phone-qr-password" type="password" autoComplete="new-password" data-autofocus className={TRANSFER_INPUT}
            value={password} onChange={e => setPassword(e.target.value)} aria-describedby="phone-qr-hint" />
          <p id="phone-qr-hint" className="text-xs text-mail-text-muted mt-1">{t('settings.transfer.passwordHint', { count: TRANSFER_PASSWORD_MIN })}</p>
        </div>
        <div>
          <label htmlFor="phone-qr-confirm" className="block text-xs text-mail-text-muted mb-1">{t('settings.transfer.confirmPassword')}</label>
          <input id="phone-qr-confirm" type="password" autoComplete="new-password" className={TRANSFER_INPUT}
            value={confirm} onChange={e => setConfirm(e.target.value)} aria-invalid={mismatch || undefined} />
          {mismatch && <p className="text-xs text-mail-danger mt-1">{t('settings.transfer.passwordMismatch')}</p>}
        </div>
        {error && <p role="alert" className="text-sm text-mail-danger">{t(error.key, error.values)}</p>}
      </>}
    </Dialog>
  );
}
