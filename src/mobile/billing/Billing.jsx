// Billing on the phone: ONE component, desktop's Billing page with the store in place of Stripe.
// It is mounted twice and shows the same content both times: as Settings > Billing (always in the
// footer group where desktop has it, Premium or not) and as the paywall layer a locked feature opens
// (`openPaywall(feature)`, Premium.jsx), which keeps the user in context with that feature marked.
//
// - desktop's BillingPlanView: the plan, "Premium: active until <date> (App Store)" or "Free", with
//   Manage subscription for a store subscription (the store's own page) and, under it, the website
//   sign-in (WebSignIn: a Stripe-bought account logs in here by email and mailed code) and, for a
//   website account, Sign out;
// - what Premium adds (Features, the locked feature highlighted);
// - without Premium, the store's plans (Plans: store price strings, Subscribe, Restore, disclosures);
// - desktop's BillingDevicesView for a website account (Devices);
// - for a website account, desktop's plan lines: who is signed in, the plan, and when it renews or
//   ends (`web` in the engine's status, from the website's subscription status).
// A website subscription has no manage link here: its page (the Stripe portal) can buy or restart a
// plan, which neither store lets an app offer. Never the web price, never a link to buy on the web.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BillingPlanView, ManageSubscriptionButton } from '../../components/settings/views/BillingViews';
import { Button } from '../../components/ui/Button';
import { SettingsPageLayout } from '../../components/ui/SettingsForm';
import { daemonCall } from '../transport.js';
import { useMobileStore } from '../store.js';
import { useT } from '../i18n.js';
import { errorKey } from '../errors.js';
import { MANAGE_URL, premiumSummary, refreshPremium } from '../premium.js';
import { formatDateOnly } from '../format.js';
import { MobileViewEnv, openExternal } from '../settings/MobileViewEnv.jsx';
import Features from './Features.jsx';
import Plans from './Plans.jsx';
import WebSignIn from './WebSignIn.jsx';
import Devices from './Devices.jsx';

export { seenAgo } from './Devices.jsx';

/** Desktop's plan label for a website subscription (BillingSettings `statusLabel`): its catalog
 *  key, the interval's key, or null for a status desktop has no label for. */
const PLAN_KEYS = { trialing: 'settings.billing.premiumTrial', past_due: 'settings.billing.premiumPastDue', canceled: 'settings.billing.canceled' };
function webPlanKey(web) {
  if (web.status === 'active') return { key: 'settings.billing.premium', interval: web.interval === 'year' ? 'settings.billing.yearly' : 'settings.billing.monthly' };
  return PLAN_KEYS[web.status] ? { key: PLAN_KEYS[web.status] } : null;
}

/** Desktop's lines under the plan for a website account: who, the plan, renewal or end. */
function WebPlanLines({ web, active }) {
  const t = useT();
  const date = web.currentPeriodEnd ? formatDateOnly(web.currentPeriodEnd, null, { alwaysShowYear: true }) : null;
  return (
    <>
      {web.email && <p className="mv-premium__note" dir="auto" data-mv-web-account>{t('mobile.premium.web.signedInAs', { email: web.email })}</p>}
      {web.status && <p className="mv-premium__note" data-mv-web-plan>{(() => { const p = webPlanKey(web); if (!p) return web.status || ''; return p.interval ? t(p.key, { billingProfile: t(p.interval) }) : t(p.key); })()}</p>}
      {date && web.status === 'trialing' && (
        <p className="mv-premium__note" data-mv-web-renewal>{t('settings.billing.freeTrialEndsYearlyBilling', { date })}</p>
      )}
      {date && active && web.status !== 'trialing' && (
        <p className="mv-premium__note" data-mv-web-renewal>
          {web.cancelAtPeriodEnd ? t('settings.billing.accessUntil', { formatDate: date }) : t('settings.billing.renews', { formatDate: date })}
        </p>
      )}
      {web.status === 'past_due' && <p className="mv-premium__error" role="alert">{t('settings.billing.paymentPastDuePleaseUpdate')}</p>}
    </>
  );
}

export default function Billing({ feature = null }) {
  const t = useT();
  const premium = useMobileStore((s) => s.premium);
  const lost = useMobileStore((s) => s.premiumLost);
  const lapsed = useMobileStore((s) => s.premiumLapsed);
  const [webDone, setWebDone] = useState(false); // a website sign-in just turned Premium on
  const [signOuts, setSignOuts] = useState(0); // a sign-out starts the website form afresh
  const [signingOut, setSigningOut] = useState(false);
  const [problem, setProblem] = useState(null); // a sign-out's error code
  const [checking, setChecking] = useState(false);
  const [replaced, setReplaced] = useState(null); // the device a QR import signed out: { clientName }
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  // A desktop's QR that set Premium up and signed another device out: the engine kept its name
  // for this page (told once).
  useEffect(() => {
    (async () => {
      try {
        const state = await daemonCall('mobile.premium.webSignIn.state', {});
        if (mounted.current && state?.replacedClient) setReplaced({ clientName: state.replacedClient.clientName || '' });
      } catch {
        // An engine without it: nothing to say.
      }
    })();
  }, []);

  // Desktop's refresh: ask the server now (the engine otherwise checks at most every 12 hours).
  const check = useCallback(async () => {
    if (checking) return;
    setChecking(true);
    setProblem(null);
    const code = await refreshPremium(true);
    if (!mounted.current) return;
    setChecking(false);
    if (code) setProblem(code);
  }, [checking]);

  const signOut = useCallback(async () => {
    if (signingOut) return;
    setSigningOut(true);
    setProblem(null);
    try {
      const reply = await daemonCall('mobile.premium.webSignOut', {});
      if (!mounted.current) return;
      setWebDone(false);
      setSignOuts((n) => n + 1);
      useMobileStore.getState().setPremium(reply);
    } catch (err) {
      if (mounted.current) setProblem(err?.code ?? 'INTERNAL');
    } finally {
      if (mounted.current) setSigningOut(false);
    }
  }, [signingOut]);

  const active = premium.premium === true;
  const lifecycleMessages = useMobileStore((s) => s.prefs.lifecycleMessages !== false);
  const store = premium.source === 'apple' || premium.source === 'google' ? premium.source : null;

  return (
    <MobileViewEnv>
      <SettingsPageLayout data-mv-billing>
        <BillingPlanView isPremium={active}
          statusLabel={active ? <span role="status">{premiumSummary(premium)}</span> : t('mobile.premium.free')}
          lines={<>
            {premium.web && <WebPlanLines web={premium.web} active={active} />}
            {lost === 'DEVICE_REPLACED' && !active && (
              <p className="mv-premium__error" role="alert" data-mv-lost>{t('mobile.premium.deviceReplaced')}</p>
            )}
            {lapsed && !active && lost !== 'DEVICE_REPLACED' && (
              <p className="mv-premium__note" role="status" data-mv-lapsed>{t('mobile.premium.lapsed')}</p>
            )}
            {replaced && (
              <p className="mv-premium__note" data-mv-replaced>
                {replaced.clientName ? t('mobile.premium.web.replaced', { name: replaced.clientName }) : t('mobile.premium.web.replacedUnknown')}
              </p>
            )}
          </>}>
          {active && store && (
            <ManageSubscriptionButton data-mv-manage={store} onClick={() => openExternal(MANAGE_URL[store])}
              hint={t('mobile.premium.manageHint', { store: t(`mobile.premium.source.${store}`) })} />
          )}
          {(active || premium.web) && (
            <Button variant="link" size="touch" fullWidth className="justify-start mv-btn-flush" data-mv-premium-refresh disabled={checking} onClick={check}>
              {t('settings.billing.refreshSubscriptionStatus')}
            </Button>
          )}
          {((active && premium.source === 'web') || premium.web) && (
            // Releases this phone's place among the account's devices; a store subscription stays.
            <Button variant="link" size="touch" fullWidth className="justify-start mv-btn-flush" data-mv-web-sign-out disabled={signingOut} onClick={signOut}>
              {t('mobile.premium.web.signOut')}
            </Button>
          )}
          {problem && <p className="mv-premium__error" role="alert">{t(errorKey(problem))}</p>}
          {(!active || webDone || !premium.web) && <WebSignIn key={signOuts} onDone={() => setWebDone(true)} />}
        </BillingPlanView>

        {!active && <p className="mv-premium__lead">{t('mobile.premium.heading')}</p>}
        <Features highlight={feature} />

        {!active && <Plans source={premium.source} />}
        {active && <Devices />}

        {/* Desktop's switch for the notes about Premium pinned in the inbox (LifecycleNotes.jsx). */}
        <label className="settings-section flex items-start gap-3 cursor-pointer" data-mv-lifecycle-toggle>
          <input type="checkbox" className="custom-checkbox mt-0.5"
            checked={lifecycleMessages}
            onChange={(e) => useMobileStore.getState().setPrefs({ lifecycleMessages: e.target.checked })} />
          <span className="block text-sm font-semibold text-mail-text">{t('lifecycle.setting.label')}</span>
        </label>
      </SettingsPageLayout>
    </MobileViewEnv>
  );
}
