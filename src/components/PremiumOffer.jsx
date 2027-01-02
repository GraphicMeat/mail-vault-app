import React, { useEffect } from 'react';
import { useT } from '../i18n/index.js';
import { useSettingsStore } from '../stores/settingsStore';
import { ensurePremiumPricing } from '../hooks/usePremiumPricing.js';
import { premiumOffer } from '../utils/pricing';

/**
 * One plan as a button, the way the website's pricing cards read: the price in
 * the currency checkout bills and, while early access sells it below the
 * standard price, that price struck beside it with the discount.
 */
function PlanButton({ plan, best, title, sub, priceKey, onChoose }) {
  const t = useT();
  return (
    <button type="button" data-testid={`lifecycle-plan-${plan.planId}`} onClick={() => onChoose(plan.planId)}
      className={`relative flex items-center gap-3 w-full text-left rounded-xl border px-4 py-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent
        ${best ? 'border-mail-accent bg-mail-accent-tint hover:bg-mail-accent/20' : 'border-mail-border bg-mail-bg hover:border-mail-accent/60'}`}>
      {best && (
        <span className="absolute -top-2.5 right-4 px-2 py-0.5 text-[11px] font-bold bg-mail-accent-fill text-white rounded-full">
          {t('lifecycle.freeNudge.offer.bestOffer')}
        </span>
      )}
      <span className="flex-1 min-w-0">
        <span className="block text-sm font-semibold text-mail-text">{title}</span>
        {sub && <span className="block text-xs text-mail-text-muted">{sub}</span>}
      </span>
      <span className="flex flex-col items-end">
        <span className="text-base font-bold text-mail-text whitespace-nowrap">{t(priceKey, { price: plan.price })}</span>
        {plan.off > 0 && (
          <span className="flex items-baseline gap-1.5 text-xs whitespace-nowrap">
            <s className="text-mail-text-muted">{plan.standard}</s>
            <span className="font-semibold text-mail-accent-text">{t('lifecycle.freeNudge.offer.off', { percent: plan.off })}</span>
          </span>
        )}
      </span>
    </button>
  );
}

/**
 * The offer: while early access sells below the standard price, a limited offer
 * for early users and the people close to them. Yearly (the trial and the
 * bigger saving) is the best offer; each plan is its own button and opens
 * Billing with that plan chosen, where the account to buy with is picked
 * (`onChoose(planId)`). The free note sells Premium with it, and so does a
 * lesson about a Premium feature (tip 12).
 */
export function PremiumOffer({ onChoose, className = 'mt-5' }) {
  const t = useT();
  const pricing = useSettingsStore((s) => s.premiumPricing);
  useEffect(() => { ensurePremiumPricing(); }, []);
  const { limited, trialDays, trialForNew, yearly, monthly } = premiumOffer(pricing);
  // Same words as the Billing tab: outside USD, GBP and EUR the price is the
  // EUR base, converted (adaptive) or charged as is (fallback).
  const mode = pricing?.pricingMode;
  const currencyNote = mode === 'adaptive'
    ? t('settings.billing.pricesShownCheckoutConvertLocal', { pricing: pricing.currency.toUpperCase() })
    : mode === 'fallback'
      ? t('settings.billing.charged', { pricing: pricing.currency.toUpperCase() })
      : null;
  return (
    <div data-testid="lifecycle-offer" className={`${className} p-4 rounded-xl border border-mail-accent/30 bg-mail-surface`}>
      {limited && (
        <>
          <p className="text-sm font-semibold text-mail-text">{t('lifecycle.freeNudge.offer.title')}</p>
          <p className="mt-1 text-xs text-mail-text-muted leading-relaxed">{t('lifecycle.freeNudge.offer.blurb')}</p>
        </>
      )}
      <div className={`flex flex-col gap-3 ${limited ? 'mt-5' : ''}`}>
        <PlanButton plan={yearly} best onChoose={onChoose} priceKey="lifecycle.freeNudge.offer.perYear"
          title={trialDays && !trialForNew ? t('lifecycle.freeNudge.cta') : t('settings.billing.yearly')}
          sub={trialDays ? t(trialForNew ? 'settings.billing.trialNewCustomers' : 'lifecycle.freeNudge.offer.trialDays', { days: trialDays }) : null} />
        <PlanButton plan={monthly} onChoose={onChoose} priceKey="lifecycle.freeNudge.offer.perMonth"
          title={t('settings.billing.monthly')} sub={t('settings.billing.cancelAnytime')} />
      </div>
      {currencyNote && (
        <p data-testid="lifecycle-offer-currency" className="mt-2 text-xs text-mail-text-muted">{currencyNote}</p>
      )}
    </div>
  );
}
