import React from 'react';
import { Star } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { useSettingsStore } from '../stores/settingsStore';
import { useLifecycleStore, lifecycleKeys } from '../stores/lifecycleStore';
import { formatDateLong } from '../utils/dateFormat';
import { Button } from './ui/Button';
import { storeSells } from '../utils/buildFlags';
import { PremiumOffer } from './PremiumOffer';
import backupsArt from '../assets/lifecycle/backups.webp';
import cleanupArt from '../assets/lifecycle/cleanup.webp';
import privacyArt from '../assets/lifecycle/privacy.webp';
import archiveArt from '../assets/lifecycle/archive.webp';
import { TIPS, tipForRow } from '../data/tips.js';
import { TipMessageView, TipPeekView } from './tips/TipMessageView';
import { TipsQuiz } from './tips/TipsQuiz';
import { LessonLeaveDialog } from './tips/LessonLeaveDialog';
import { LessonStopDialog } from './tips/LessonStopDialog';
import { NoteChrome } from './NoteChrome';

const GITHUB_URL = 'https://github.com/GraphicMeat/mail-vault-app';

// What Premium is for, told as scenes rather than a feature list. The first
// is the hero; the rest sit side by side.
const SCENES = [
  { id: 'backups', art: backupsArt },
  { id: 'cleanup', art: cleanupArt },
  { id: 'privacy', art: privacyArt },
];

function Scene({ id, art, hero }) {
  const t = useT();
  return (
    <li data-testid="lifecycle-scene" data-scene={id}
      className={`overflow-hidden rounded-xl border border-mail-border bg-mail-surface ${hero ? 'sm:col-span-2' : ''}`}>
      <img src={art} alt="" aria-hidden="true" decoding="async"
        className={`block w-full object-cover bg-[#141018] ${hero ? 'aspect-[16/8]' : 'aspect-video'}`} />
      <div className="px-4 py-3">
        <h3 className="text-sm font-semibold text-mail-text">{t(`lifecycle.freeNudge.scene.${id}.title`)}</h3>
        <p className="mt-1 text-xs text-mail-text-muted leading-relaxed">{t(`lifecycle.freeNudge.scene.${id}.blurb`)}</p>
      </div>
    </li>
  );
}

/**
 * The reader's view of one lifecycle message, labelled as what it is. It was
 * written by the app on this computer; nothing was sent. A tip is drawn by
 * TipMessageView in the same frame, a tip's read-only preview (the store's
 * `peek`) by TipPeekView, and the quiz (`quizOpen`) by TipsQuiz, over whatever
 * else is open. "Leave this lesson?" (LessonLeaveDialog) and "Stop the daily lessons?"
 * (LessonStopDialog) live here, with the
 * lessons it asks about. `onOpenSettings({ tab, section })`: a tip's "More like
 * this in Settings".
 */
export function LifecycleMessageView({ onOpenBilling, onOpenSettings }) {
  const quizOpen = useLifecycleStore((s) => s.quizOpen);
  return (
    <>
      {quizOpen
        ? <TipsQuiz onClose={() => useLifecycleStore.getState().closeQuiz()} />
        : <LifecycleNote onOpenBilling={onOpenBilling} onOpenSettings={onOpenSettings} />}
      <LessonLeaveDialog />
      <LessonStopDialog />
    </>
  );
}

function LifecycleNote({ onOpenBilling, onOpenSettings }) {
  const t = useT();
  const row = useLifecycleStore((s) => s.rows.find((r) => r.id === s.openId));
  const peek = useLifecycleStore((s) => s.peek);
  const periodEnd = useSettingsStore((s) => s.billingProfile?.currentPeriodEnd);
  // A tip's preview shows over whatever is open; Back (or closing) leaves it.
  if (peek != null && TIPS[peek - 1]) return <TipPeekView key={peek} tip={TIPS[peek - 1]} onOpenSettings={onOpenSettings} />;
  if (row?.kind === 'tip') {
    const tip = tipForRow(row);
    return tip ? <TipMessageView row={row} tip={tip} onOpenSettings={onOpenSettings} /> : null;
  }
  const keys = row && lifecycleKeys(row.kind);
  if (!row || !keys) return null;

  const body = t(keys.bodyKey, { date: periodEnd ? formatDateLong(periodEnd) : '' });

  return (
    <NoteChrome row={row} title={t(keys.subjectKey)} footer={(
      <p data-testid="lifecycle-message-footer" className="mt-8 pt-4 border-t border-mail-border text-xs text-mail-text-muted leading-relaxed">
        {t('lifecycle.footer')}
      </p>
    )}>
        <p data-testid="lifecycle-message-body" className="text-sm text-mail-text leading-relaxed whitespace-pre-line">{body}</p>

        {keys.vision && (
          <>
            <ul className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-3">
              {SCENES.map((s, i) => <Scene key={s.id} {...s} hero={i === 0} />)}
            </ul>

            <div data-testid="lifecycle-free-feature"
              className="mt-3 flex items-center gap-4 p-3 rounded-xl border border-dashed border-mail-border">
              <img src={archiveArt} alt="" aria-hidden="true" decoding="async"
                className="flex-shrink-0 w-28 aspect-[16/10] rounded-lg object-cover bg-[#141018]" />
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-sm font-semibold text-mail-text">
                  {t('lifecycle.freeNudge.freeTitle')}
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide bg-mail-border text-mail-text-muted">
                    {t('lifecycle.freeBadge')}
                  </span>
                </div>
                <p className="mt-1 text-xs text-mail-text-muted leading-relaxed">{t('lifecycle.freeNudge.freeBlurb')}</p>
              </div>
            </div>
          </>
        )}


        {keys.outroKey && (
          <p data-testid="lifecycle-message-outro" className="mt-5 text-sm text-mail-text leading-relaxed">{t(keys.outroKey)}</p>
        )}

        {keys.vision && !storeSells() ? (
          <PremiumOffer onChoose={(planId) => { useSettingsStore.getState().chooseBillingPlan(planId); onOpenBilling?.(); }} />
        ) : (
          <div className="mt-6">
            <Button variant="primary" size="md" onClick={onOpenBilling} data-testid="lifecycle-open-billing">
              {t(keys.vision ? 'tips.seePremium' : keys.ctaKey)}
            </Button>
          </div>
        )}

        {keys.vision && (
          <div data-testid="lifecycle-star" className="mt-6 flex items-start gap-3 p-4 rounded-xl bg-mail-surface border border-mail-border">
            <Star size={16} aria-hidden="true" className="mt-0.5 flex-shrink-0 text-amber-400 fill-amber-400" />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-mail-text">{t('lifecycle.freeNudge.star.title')}</p>
              <p className="mt-1 text-xs text-mail-text-muted leading-relaxed">{t('lifecycle.freeNudge.star.blurb')}</p>
              <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" data-testid="lifecycle-star-link"
                className="mt-2 inline-flex items-center gap-1.5 text-xs font-semibold text-mail-accent-text hover:underline">
                <Star size={12} aria-hidden="true" />
                {t('lifecycle.freeNudge.star.link')}
              </a>
            </div>
          </div>
        )}

    </NoteChrome>
  );
}
