// "Bought on the website? Sign in": a website account's Premium on this phone, by its email and the
// mailed code (`mobile.premium.webSignIn.*`), so an account bought with Stripe logs in here. A
// sign-in that signed another device out says which one. Part of the Billing component.
//
// Like desktop, the code fills itself in: after the code is asked for, the engine looks for the
// mail in Inbox and Spam of the accounts here that receive the address (only the mail naming this
// phone's request, never another device's), and on `mobile.premium.signinCode` "found" the form
// signs in with it (`webSignIn.verify {found: true}`: the code stays in the engine). A desktop's
// QR may have handed over the billing address: the form starts with it (`webSignIn.state`).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { daemonCall, listen } from '../transport.js';
import { useMobileStore } from '../store.js';
import { useT, getMobileLocale } from '../i18n.js';
import { errorKey } from '../errors.js';
import { Button } from '../../components/ui/Button.jsx';

const APP_VERSION = import.meta.env?.MV_APP_VERSION || '';
export const SIGNIN_CODE_EVENT = 'mobile.premium.signinCode';

export default function WebSignIn({ onDone }) {
  const t = useT();
  const [step, setStep] = useState('closed'); // closed | email | code | done
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null); // an error code
  const [replaced, setReplaced] = useState(null); // { clientName } or {}
  const [noPremium, setNoPremium] = useState(false);
  const [looking, setLooking] = useState(false); // the engine is looking for the code mail
  // Sign in with an account: the phone's accounts are the addresses offered, as desktop's address
  // picker; `other` types one that is not an account here.
  const accounts = useMobileStore((s) => s.accounts);
  const addresses = [...new Set((accounts || []).filter((a) => !a?.hidden && a?.email).map((a) => a.email))];
  const [other, setOther] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  // The address to start with (a pending request's, or the one a desktop's QR handed over), and a
  // look still running or a code found while this form was closed.
  const resume = useRef(null);
  useEffect(() => {
    let gone = false;
    (async () => {
      try {
        const state = await daemonCall('mobile.premium.webSignIn.state', {});
        if (gone || !state?.email) return;
        setEmail((e) => e || state.email);
        if (state.active || state.found) resume.current = state;
      } catch {
        // An engine without it: the form starts empty.
      }
    })();
    return () => { gone = true; };
  }, []);

  const start = useCallback(async () => {
    setBusy(true);
    setProblem(null);
    try {
      await daemonCall('mobile.premium.webSignIn.start', { email: email.trim(), lang: getMobileLocale() });
      if (mounted.current) { setCode(''); setStep('code'); setLooking(true); }
    } catch (err) {
      if (mounted.current) setProblem(err?.code ?? 'INTERNAL');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [email]);

  // A verify in flight (typed or found): a found code that arrives meanwhile waits for it
  // (`foundWaiting`) and is tried only if that verify did not sign in. The engine keeps the code
  // until a verify with it gets a definite answer.
  const verifying = useRef(false);
  const foundWaiting = useRef(false);

  // `found`: sign in with the code the engine found in the mail, not the typed one.
  const verify = useCallback(async (found = false) => {
    if (verifying.current) {
      if (found) foundWaiting.current = true;
      return;
    }
    verifying.current = true;
    let signedIn = false;
    setBusy(true);
    setProblem(null);
    try {
      const reply = await daemonCall('mobile.premium.webSignIn.verify', {
        email: email.trim(),
        ...(found ? { found: true } : { code: code.trim() }),
        ...(APP_VERSION ? { appVersion: APP_VERSION } : {}),
      });
      if (mounted.current) setLooking(false);
      if (!mounted.current) return;
      if (reply?.premium) {
        signedIn = true;
        setReplaced(reply.replacedClient ? { clientName: reply.replacedClient.clientName || '' } : null);
        setStep('done');
        onDone(reply); // before the store flips to "active", so this form stays to say who was signed out
      } else {
        setNoPremium(true);
      }
      useMobileStore.getState().setPremium(reply);
    } catch (err) {
      const c = err?.code ?? 'INTERNAL';
      if (mounted.current) {
        if (c === 'DEVICE_REPLACED') useMobileStore.getState().setPremiumLost('DEVICE_REPLACED');
        setProblem(c);
      }
    } finally {
      verifying.current = false;
      if (mounted.current) setBusy(false);
      const again = foundWaiting.current && !signedIn && !found && mounted.current;
      foundWaiting.current = false;
      if (again) verifyRef.current(true);
    }
  }, [email, code, onDone]);

  const verifyRef = useRef(verify);
  verifyRef.current = verify;
  const emailRef = useRef(email);
  emailRef.current = email;
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    try {
      return listen('mobile.premium.signinCode', (payload) => {
        const mine = payload?.email && payload.email.toLowerCase() === emailRef.current.trim().toLowerCase();
        if (!mine || !mounted.current || stepRef.current !== 'code') return;
        if (payload.state === 'found') verifyRef.current(true);
        else setLooking(false);
      });
    } catch {
      return undefined; // No event bridge (plain browser dev): the code is typed.
    }
  }, []);

  const open = () => {
    const state = resume.current;
    resume.current = null;
    if (state && state.email.toLowerCase() === email.trim().toLowerCase()) {
      setStep('code');
      setLooking(!!state.active);
      if (state.found) verifyRef.current(true);
    } else {
      const known = addresses.find((a) => a.toLowerCase() === email.trim().toLowerCase());
      if (known) setEmail(known);
      else if (!email.trim() && addresses.length) setEmail(addresses[0]);
      setOther(!known && Boolean(email.trim()));
      setStep('email');
    }
  };
  const close = () => {
    setStep('closed');
    setProblem(null);
    setNoPremium(false);
    setLooking(false);
    daemonCall('mobile.premium.webSignIn.cancel', {}).catch(() => {});
  };

  if (step === 'done') {
    return (
      <div className="mv-premium__web" role="status">
        <p>{t('mobile.premium.web.done')}</p>
        {replaced && (
          <p data-mv-replaced>
            {replaced.clientName
              ? t('mobile.premium.web.replaced', { name: replaced.clientName })
              : t('mobile.premium.web.replacedUnknown')}
          </p>
        )}
      </div>
    );
  }
  if (step === 'closed') {
    return (
      <Button variant="link" size="touch" fullWidth className="mt-5 justify-start mv-btn-flush" onClick={open}>
        {t('mobile.premium.web.prompt')}
      </Button>
    );
  }
  // A code that can no longer be used (expired, spent, locked) asks for a new one.
  const needNewCode = problem === 'CODE_EXPIRED';
  return (
    <form
      className="mv-premium__web"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        if (step === 'email') start();
        else if (!needNewCode) verify(false);
      }}
    >
      {step === 'email' ? (
        <>
          {addresses.length > 0 && (
            <label className="mv-premium__field">
              <span>{t('mobile.premium.web.email')}</span>
              <select value={other ? '' : email} data-mv-signin-account onChange={(e) => {
                const v = e.target.value;
                setOther(!v);
                setEmail(v);
              }}>
                {addresses.map((a) => <option key={a} value={a}>{a}</option>)}
                <option value="">{t('mobile.premium.web.otherAddress')}</option>
              </select>
            </label>
          )}
          {(addresses.length === 0 || other) && (
            <label className="mv-premium__field">
              <span>{addresses.length ? t('mobile.premium.web.otherAddress') : t('mobile.premium.web.email')}</span>
              <input type="email" inputMode="email" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
          )}
        </>
      ) : (
        <>
          <p className="mv-premium__hint" dir="auto">{t('mobile.premium.web.codeSent', { email: email.trim() })}</p>
          {looking && <p className="mv-premium__hint" role="status" data-mv-code-looking>{t('mobile.premium.web.looking')}</p>}
          <label className="mv-premium__field">
            <span>{t('mobile.premium.web.code')}</span>
            <input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={12} value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
        </>
      )}
      {problem && <p className="mv-premium__error" role="alert">{t(errorKey(problem))}</p>}
      {noPremium && <p className="mv-premium__error" role="alert">{t('mobile.premium.web.noPremium')}</p>}
      <div className="mv-premium__row">
        <Button variant="link" size="touch" disabled={busy} onClick={close}>
          {t('common.cancel')}
        </Button>
        {step === 'email' && (
          <Button variant="primary" size="touch" type="submit" disabled={busy || !email.includes('@')}>
            {busy ? t('mobile.premium.web.sending') : t('mobile.premium.web.sendCode')}
          </Button>
        )}
        {step === 'code' && needNewCode && (
          <Button variant="primary" size="touch" disabled={busy} onClick={start}>{t('mobile.premium.web.newCode')}</Button>
        )}
        {step === 'code' && !needNewCode && (
          <Button variant="primary" size="touch" type="submit" disabled={busy || !code.trim()}>
            {busy ? t('mobile.premium.web.verifying') : t('mobile.premium.web.verify')}
          </Button>
        )}
      </div>
    </form>
  );
}
