import React from 'react';
import { ExternalLink } from 'lucide-react';
import { storeSells } from '../utils/buildFlags.js';
import { openInBrowser } from '../services/billingApi';
import { useT } from '../i18n/index.js';
import { appLink } from '../services/appLink.js';

const FEATURES_URL = appLink('https://mailvaultapp.com/features.html#premium', 'premium_link');

/**
 * "See everything in Premium" — the one link every premium gate shares, so a
 * locked surface can say what else the subscription covers without each gate
 * growing its own copy of the list.
 *
 * Hidden where an app store sells Premium (the App Store build, the phone), as the
 * price line is: the page carries the website's price, a path to buying outside the
 * store that a store build must not show.
 */
export function PremiumFeaturesLink({ className = '' }) {
  const t = useT();
  if (storeSells()) return null;

  return (
    <button
      type="button"
      onClick={() => openInBrowser(FEATURES_URL).catch(() => {})}
      className={`inline-flex items-center gap-1.5 text-xs text-mail-text-muted hover:text-mail-accent-text transition-colors ${className}`}
    >
      {t('premiumLink.seeEverythingPremium')}
      <ExternalLink size={12} />
    </button>
  );
}
