import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CreditCard, Loader, RefreshCw } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { openInBrowser } from '../../services/billingApi';
import { buyStorePlan, isAndroid, loadStorePlans, restoreStorePlans, storeName } from '../../services/storeBilling';
import { PlanPicker, defaultPlanId, planCtaLabel } from './PlanPicker';

const LINKS = [['mobile.premium.terms', 'https://mailvaultapp.com/terms.html'], ['mobile.premium.privacy', 'https://mailvaultapp.com/privacy.html']];

/**
 * Premium as the app store sells it: its plans, its prices, its payment sheet, Restore, and the words
 * a store asks for beside a subscription (what it costs after the trial, that it renews, how to
 * cancel, the terms). `onPremium(text)` once Premium is on; everything else is said here.
 */
export function StorePlans({ chosenPlanId, onChoose, onPremium }) {
  const t = useT();
  const [offer, setOffer] = useState(null); // { plans } or { error }; null while the store is asked
  const [busy, setBusy] = useState(null);   // 'buy' or 'restore'
  const [said, setSaid] = useState(null);   // { text } or { error }
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);

  const load = useCallback(async () => {
    setOffer(null);
    const next = await loadStorePlans();
    if (here.current) setOffer(next);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (what, work) => {
    setBusy(what);
    setSaid(null);
    const result = await work();
    if (result.on) onPremium(result.text);
    if (!here.current) return;
    setSaid(result.on ? null : result);
    setBusy(null);
  };

  const plans = offer?.plans;
  const planId = plans?.some((p) => p.planId === chosenPlanId) ? chosenPlanId : defaultPlanId(plans);
  const plan = plans?.find((p) => p.planId === planId);
  const store = storeName();
  return (
    <div className="settings-section space-y-4" data-testid="store-plans">
      <h4 className="text-sm font-semibold text-mail-text">{t('mobile.premium.plans')}</h4>
      {!offer && (
        <p className="flex items-center justify-center py-8 text-mail-text-muted text-xs gap-2" role="status">
          <Loader size={14} className="animate-spin" /> {t('settings.billing.loadingPlans')}
        </p>
      )}
      {offer?.error && (
        <div className="space-y-3">
          <p className="text-xs text-mail-text-muted">{offer.error}</p>
          <button onClick={load} className="px-4 py-2 text-sm font-medium border border-mail-border rounded-lg hover:border-mail-accent transition-colors text-mail-text flex items-center gap-1.5">
            <RefreshCw size={14} /> {t('common.retry')}
          </button>
        </div>
      )}
      {plan && (
        <>
          <PlanPicker plans={plans} selectedId={planId} onSelect={onChoose} name="store-plan" label={t('mobile.premium.plans')} />
          <button onClick={() => run('buy', () => buyStorePlan(plan))} disabled={!!busy} data-testid="store-buy"
            className="w-full py-2.5 text-sm font-semibold bg-mail-accent-fill text-white rounded-lg hover:bg-mail-accent-hover transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5">
            {busy === 'buy' ? <Loader size={14} className="animate-spin" /> : <CreditCard size={14} />}
            {busy === 'buy' ? t('mobile.premium.subscribing') : plan.trialEligible ? planCtaLabel(plan) : t('mobile.premium.subscribe')}
          </button>
        </>
      )}
      {said?.error && <p className="text-xs text-mail-danger" role="alert">{said.error}</p>}
      {said?.text && <p className="text-xs text-mail-text" role="status">{said.text}</p>}
      <button onClick={() => run('restore', restoreStorePlans)} disabled={!!busy} data-testid="store-restore"
        className="w-full py-2.5 text-sm font-medium text-mail-accent-text border border-mail-border rounded-lg hover:border-mail-accent transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5">
        {busy === 'restore' && <Loader size={14} className="animate-spin" />}
        {busy === 'restore' ? t('mobile.premium.restoring') : t('mobile.premium.restore')}
      </button>
      {plan && (
        <div className="text-xs text-mail-text-muted leading-relaxed space-y-1.5" data-testid="store-terms">
          <p>
            {plan.trialEligible && `${t('settings.billing.trialThenPrice', { days: plan.trialDays, price: plan.formattedAmount })} `}
            {t('mobile.premium.disclosure.charge', { store })} {t('mobile.premium.disclosure.renew')} {t(isAndroid() ? 'mobile.premium.disclosure.cancelGoogle' : 'mobile.premium.disclosure.cancelApple', { store })}
          </p>
        </div>
      )}
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {LINKS.map(([key, url]) => (
          <button key={key} type="button" onClick={() => openInBrowser(url).catch(() => {})} className="text-mail-accent-text hover:underline">{t(key)}</button>
        ))}
      </p>
    </div>
  );
}
