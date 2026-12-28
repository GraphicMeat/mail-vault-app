import React, { useState } from 'react';
import { Loader } from 'lucide-react';
import { getLocale, useT } from '../../i18n/index.js';
import { BillingRateLimitError, fetchSubscriptionStatus, getClientInfo, signinStart, signinVerify } from '../../services/billingApi';
import { newRequestRef } from '../../services/workflows/signinCodeWatch';
import { hasPremiumAccess, useSettingsStore } from '../../stores/settingsStore';
import { signInFailureNotice } from '../settings/BillingSettings';
import { PremiumFeatureList } from '../settings/PremiumFeatureList';
import { StorePlans } from './StorePlans';

/** All a store build shows without a subscription: the store's plans and trial, Restore, and the way in for a plan bought elsewhere. */
export function SubscribeScreen() {
  const t = useT();
  // Used before: say that nothing on the device is gone.
  const returning = useSettingsStore((s) => s.onboardingComplete);
  const [planId, setPlanId] = useState(null);
  return (
    <main className="subscribe-content" data-testid="subscribe-screen">
      <header className="text-center">
        <h1 className="text-3xl font-display font-bold text-mail-text">
          <span className="text-mail-accent-text">{t('app.mail')}</span>{t('app.vault')}
        </h1>
        <p className="text-sm text-mail-text-muted mt-2">{t(returning ? 'gate.returning' : 'gate.intro')}</p>
      </header>
      {/* Premium arrives as the billing profile, and the app opens on it. */}
      <StorePlans chosenPlanId={planId} onChoose={setPlanId} onPremium={() => {}} />
      <LogIn />
      <PremiumFeatureList isPremium brief />
    </main>
  );
}

/** Logs in to a subscription bought on the website: the address, then the code mailed to it. */
function LogIn() {
  const t = useT();
  const [email, setEmail] = useState(() => useSettingsStore.getState().billingLastPremiumEmail || '');
  const [sent, setSent] = useState(null); // { email, refs } once a code is on its way
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);

  const run = async (work) => {
    setBusy(true);
    setProblem(null);
    try { await work(); } catch (e) {
      setProblem(e instanceof BillingRateLimitError ? t('settings.billing.tooManyCodes', { minutes: Math.max(1, Math.ceil(e.retryAfterMs / 60000)) })
        : e.code === 'code_expired' ? t('settings.billing.codeExpired')
        : e.code === 'code_wrong' ? t('settings.billing.codeWrong')
        : e.message || t('errors.billingUnreachable'));
    } finally { setBusy(false); }
  };

  const send = () => run(async () => {
    const to = email.trim().toLowerCase();
    const ref = newRequestRef();
    await signinStart(to, getLocale(), ref);
    setCode('');
    setSent((was) => ({ email: to, refs: [...(was?.email === to ? was.refs : []), ref].slice(-3) }));
  });

  const verify = () => run(async () => {
    const customerId = await signinVerify(sent.email, code.trim(), sent.refs);
    // The code is spent: a failure from here on asks for a new one.
    setSent(null);
    const client = await getClientInfo();
    const result = await fetchSubscriptionStatus({ customerId, email: sent.email, register: true, ...client });
    if (!hasPremiumAccess(result)) { setProblem(signInFailureNotice(result)); return; }
    const { setBillingEmail, setBillingProfile } = useSettingsStore.getState();
    setBillingEmail(result.customerEmail || sent.email);
    setBillingProfile(result);
  });

  return (
    <form className="settings-section space-y-3" data-testid="subscribe-login"
      onSubmit={(e) => { e.preventDefault(); void (sent ? verify() : send()); }}>
      <h2 className="text-sm font-semibold text-mail-text">{t('gate.haveOne')}</h2>
      <p className="text-xs text-mail-text-muted">{sent ? t('settings.billing.codeSent', { email: sent.email }) : t('gate.logInHint')}</p>
      {sent ? (
        <input key="code" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={12} required autoFocus
          className="settings-input w-full" aria-label={t('settings.billing.code')} placeholder={t('settings.billing.code')}
          value={code} onChange={(e) => setCode(e.target.value)} />
      ) : (
        <input key="email" type="email" autoComplete="email" autoCapitalize="none" required
          className="settings-input w-full" aria-label={t('account.emailAddress')} placeholder={t('account.emailAddress')}
          value={email} onChange={(e) => setEmail(e.target.value)} />
      )}
      {problem && <p className="text-xs text-mail-danger" role="alert">{problem}</p>}
      <button type="submit" disabled={busy}
        className="w-full py-2.5 text-sm font-medium text-mail-accent-text border border-mail-border rounded-lg hover:border-mail-accent transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5">
        {busy && <Loader size={14} className="animate-spin" />}
        {t(sent ? 'gate.logIn' : 'settings.billing.emailMeCode')}
      </button>
      {sent && (
        <p className="flex gap-4 text-xs">
          <button type="button" disabled={busy} onClick={send} className="text-mail-accent-text hover:underline">{t('settings.billing.newCode')}</button>
          <button type="button" disabled={busy} onClick={() => { setSent(null); setProblem(null); }} className="text-mail-text-muted hover:underline">{t('common.cancel')}</button>
        </p>
      )}
    </form>
  );
}
