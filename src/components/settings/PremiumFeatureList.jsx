// src/components/settings/PremiumFeatureList.jsx
import React from 'react';
import { Check, Lock, ChevronRight, ExternalLink as LinkIcon } from 'lucide-react';
import { soldFeatures } from '../../data/premiumFeatures.js';
import { premiumFeatureUrl } from '../../services/premiumFeatureUrl.js';
import { ExternalLink } from '../ui/ExternalLink';
import { getLocale, useT } from '../../i18n/index.js';

/**
 * What the subscription actually buys, in the one place someone goes to decide.
 *
 * Renders in every build, App Store included: a feature list carries no price
 * and is not a purchase path, so the MAS guards around the plan cards do not
 * apply here. Each title links to the website's page about it, which has no price either.
 * `brief`: names only, where no free version stands beside it (the blurbs compare).
 */
export function PremiumFeatureList({ isPremium, onNavigate, brief = false }) {
  const t = useT();

  return (
    <div className="settings-section">
      <h4 className="text-sm font-semibold text-mail-text mb-3">{t('premium.list.title')}</h4>
      <ul className="space-y-1">
        {soldFeatures().map((f) => {
          const Icon = f.icon;
          return (
            <li
              key={f.id}
              data-testid={`premium-feature-${f.id}`}
              data-state={isPremium ? 'included' : 'locked'}
              className={`flex gap-3 py-2 border-b border-mail-border last:border-0 ${brief ? 'items-center' : 'items-start'}`}
            >
              <div className="w-7 h-7 rounded bg-mail-accent/10 flex items-center justify-center flex-shrink-0">
                <Icon size={14} className="text-mail-accent-text" />
              </div>
              <div className="min-w-0 flex-1">
                {/* As tall as the icon, so the two share a centre. */}
                <div className="flex items-center gap-1.5 min-h-7">
                  <ExternalLink href={premiumFeatureUrl(f.id, getLocale())} title={t('premium.list.onWebsite')}
                    className="text-sm font-medium text-mail-text hover:text-mail-accent-text inline-flex items-center gap-1.5 min-w-0">
                    {t(f.titleKey)}
                    <LinkIcon size={12} className="text-mail-text-muted flex-shrink-0" aria-hidden="true" />
                  </ExternalLink>
                  {isPremium
                    ? <Check size={13} className="text-mail-success flex-shrink-0" aria-label={t('premium.list.included')} />
                    : <Lock size={12} className="text-mail-text-muted flex-shrink-0" aria-label={t('premium.list.locked')} />}
                </div>
                {!brief && <p className="text-xs text-mail-text-muted leading-snug">{t(f.blurbKey)}</p>}
              </div>
              {f.tab && onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate(f.tab, f.section)}
                  className="flex items-center gap-0.5 text-xs text-mail-accent-text hover:underline flex-shrink-0 min-h-7"
                >
                  {t('common.open')}
                  <ChevronRight size={13} />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
