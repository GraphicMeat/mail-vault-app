// "Import from computer": the accounts of MailVault on the computer, brought over with the set-up
// code it shows (Settings > Accounts > Set up the mobile app). Four steps: what to do on the
// computer (with pictures and the FAQ entry), the camera (it reads every part of the code, "Part 2
// of 3"; a new code on the computer starts it over), the password the user picked there, and what
// was added. The camera is ScanStep.jsx; the import itself is the caller's `onImport({ frames,
// password })` (the store's `mobile.transfer.import`), answering `{ ok, imported, existing, skipped }`
// or `{ ok: false, code }`. `onDone({ imported })` after the result, `onCancel()` for Back on the
// first step. The password and the frames live in this component only and go with it.
//
// For onboarding: render this directly, with the same three props.
import React, { useState } from 'react';
import { useT, getMobileLocale } from './i18n.js';
import { ScanStep } from './ScanStep.jsx';
import { faqUrl } from '../services/faqUrl.js';
import { appLink } from '../services/appLink.js';
import settingsShot from './assets/import/desktop-settings.png';
import qrShot from './assets/import/desktop-qr.png';
import { Button } from '../components/ui/Button.jsx';

const MIN_PASSWORD = 12;

/** The FAQ entry with the same steps, tagged as opened from the phone. */
export function importFaqUrl(locale) {
  return appLink(`${faqUrl(locale)}#phone-import`, 'mobile_import');
}

const REASON_KEYS = {
  invalid: 'mobile.import.reason.invalid',
  'no-secret': 'mobile.import.reason.noSecret',
  internal: 'mobile.import.reason.internal',
};

const ERROR_KEYS = {
  BAD_PASSWORD: 'mobile.import.badPassword',
  PASSWORD_SHORT: 'mobile.import.passwordShort',
  INVALID: 'mobile.import.invalid',
};

export default function ImportFromDesktop({ onImport, onDone, onCancel, translate, language }) {
  const t = useT();
  const label = translate || t;
  const [step, setStep] = useState('intro'); // 'intro' | 'scanning' | 'password' | 'result'
  const [frames, setFrames] = useState(null);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorCode, setErrorCode] = useState(null);
  const [result, setResult] = useState(null);

  const startScan = () => {
    setErrorCode(null);
    setFrames(null);
    setStep('scanning');
  };

  const submit = async (e) => {
    e.preventDefault();
    if (busy || [...password].length < MIN_PASSWORD || !frames) return;
    setBusy(true);
    setErrorCode(null);
    let reply;
    try {
      reply = await onImport({ frames, password });
    } catch {
      reply = { ok: false, code: 'INTERNAL' };
    }
    setBusy(false);
    setPassword('');
    if (reply?.ok) {
      setFrames(null);
      setResult({
        imported: reply.imported ?? [],
        existing: reply.existing ?? [],
        skipped: reply.skipped ?? [],
        // The computer's website Premium came with the code and this phone took it.
        premium: reply.billing?.adopted === true,
      });
      setStep('result');
      return;
    }
    setErrorCode(reply?.code ?? 'INTERNAL');
  };

  if (step === 'result' && result) {
    const nothing = !result.imported.length && !result.existing.length && !result.skipped.length;
    return (
      <section className="mv-add mv-import" aria-labelledby="mv-import-title">
        <div className="mv-add__bar" />
        <h1 id="mv-import-title" className="mv-add__title">{label('mobile.import.resultTitle')}</h1>
        <div className="mv-add__form">
          {nothing && <p className="mv-add__lead">{label('mobile.import.none')}</p>}
          {result.premium && <p className="mv-add__lead" role="status" data-mv-import-premium>{label('mobile.import.premiumSetUp')}</p>}
          {result.imported.length > 0 && (
            <>
              <h2 className="mv-add__section" id="mv-import-added">{label('mobile.import.imported')}</h2>
              <ul className="mv-import__list" aria-labelledby="mv-import-added">
                {result.imported.map((email) => <li key={email} dir="auto">{email}</li>)}
              </ul>
            </>
          )}
          {result.existing.length > 0 && (
            <>
              <h2 className="mv-add__section" id="mv-import-existing">{label('mobile.import.existing')}</h2>
              <ul className="mv-import__list" aria-labelledby="mv-import-existing">
                {result.existing.map((email, i) => <li key={`${email}-${i}`} dir="auto">{email}</li>)}
              </ul>
            </>
          )}
          {result.skipped.length > 0 && (
            <>
              <h2 className="mv-add__section" id="mv-import-skipped">{label('mobile.import.skipped')}</h2>
              <ul className="mv-import__list" aria-labelledby="mv-import-skipped">
                {result.skipped.map((s, i) => (
                  <li key={`${s.email}-${i}`}>
                    <span dir="auto">{s.email}</span>
                    <span className="mv-import__reason">{label(REASON_KEYS[s.reason] ?? 'mobile.import.reason.other')}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <Button variant="primary" size="touch" fullWidth className="mt-2" onClick={() => onDone?.({ imported: result.imported })}>
            {label('common.done')}
          </Button>
        </div>
      </section>
    );
  }

  if (step === 'password') {
    const canImport = !busy && [...password].length >= MIN_PASSWORD;
    return (
      <section className="mv-add mv-import" aria-labelledby="mv-import-title">
        <div className="mv-add__bar">
          <Button variant="link" size="touch" data-mv-back disabled={busy} onClick={() => { setFrames(null); setPassword(''); setErrorCode(null); setStep('intro'); }}>
            {label('common.back')}
          </Button>
        </div>
        <h1 id="mv-import-title" className="mv-add__title">{label('mobile.import.passwordTitle')}</h1>
        <p className="mv-add__lead">{label('mobile.import.passwordHint')}</p>
        <form className="mv-add__form" onSubmit={submit} noValidate>
          <div className="mv-field">
            <label className="mv-field__label" htmlFor="mv-import-password">{label('mobile.import.password')}</label>
            <div className="mv-import__secret">
              <input
                id="mv-import-password"
                className="mv-input"
                type={showPassword ? 'text' : 'password'}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={password}
                disabled={busy}
                onChange={(e) => setPassword(e.target.value)}
              />
              <Button variant="link" size="touch" aria-controls="mv-import-password" onClick={() => setShowPassword((v) => !v)}>
                {showPassword ? label('mobile.import.hide') : label('mobile.import.show')}
              </Button>
            </div>
          </div>
          {errorCode && <p className="mv-add__error" role="alert">{label(ERROR_KEYS[errorCode] ?? 'mobile.import.failed')}</p>}
          {errorCode === 'INVALID' ? (
            <Button variant="primary" size="touch" fullWidth className="mt-2" onClick={startScan}>{label('mobile.import.scanAgain')}</Button>
          ) : (
            <Button variant="primary" size="touch" fullWidth className="mt-2" type="submit" disabled={!canImport} aria-busy={busy}>
              {busy ? label('mobile.import.importing') : label('mobile.import.import')}
            </Button>
          )}
        </form>
      </section>
    );
  }

  if (step === 'scanning') {
    return (
      <ScanStep label={label} prompt={label('mobile.import.scanning')} foreignText={label('mobile.import.notOurs')}
        onCancel={() => setStep('intro')}
        onFrames={(got) => {
          setFrames(got);
          setPassword('');
          setStep('password');
        }} />
    );
  }

  return (
    <section className="mv-add mv-import" aria-labelledby="mv-import-title">
      <div className="mv-add__bar">
        {onCancel && (
          <Button variant="link" size="touch" data-mv-back onClick={onCancel}>{label('common.back')}</Button>
        )}
      </div>
      <h1 id="mv-import-title" className="mv-add__title">{label('mobile.import.title')}</h1>
      <p className="mv-add__lead">{label('mobile.import.lead')}</p>
      <div className="mv-add__form">
        <ol className="mv-import__steps">
          <li>{label('mobile.import.step1')}</li>
          <li>{label('mobile.import.step2')}</li>
          <li>{label('mobile.import.step3')}</li>
        </ol>
        <div className="mv-import__shots">
          <img src={settingsShot} alt={label('mobile.import.shotSettings')} className="mv-import__shot" />
          <img src={qrShot} alt={label('mobile.import.shotQr')} className="mv-import__shot" />
        </div>
        <a className="mv-import__faq" href={importFaqUrl(language || getMobileLocale())} target="_blank" rel="noopener noreferrer">
          {label('mobile.import.faq')}
        </a>
        <Button variant="primary" size="touch" fullWidth className="mt-2" onClick={startScan}>{label('mobile.import.scan')}</Button>
      </div>
    </section>
  );
}
