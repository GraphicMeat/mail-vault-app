import React, { useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useSettingsStore } from '../stores/settingsStore';
import { useAccountStore } from '../stores/accountStore';
import { onboardingSteps } from './onboarding/steps.js';
import { Splash } from './onboarding/Splash';
import { StorageStep } from './onboarding/StorageStep';
import { AccountStep } from './onboarding/AccountStep';
import { useT } from '../i18n/index.js';

export function Onboarding({ onComplete }) {
  const t = useT();
  // Accounts live in useAccountStore, not useSettingsStore — App.jsx:122 reads
  // them the same way. Only `onboardingComplete` is a setting.
  const accounts = useAccountStore(s => s.accounts) || [];
  const setOnboardingComplete = useSettingsStore(s => s.setOnboardingComplete);
  const skipOnboarding = useSettingsStore(s => s.skipOnboarding);
  const skippedAt = useSettingsStore(s => s.onboardingSkippedAt);

  // Frozen at mount: adding the first account mid-flow must not renumber the
  // steps under the user's feet.
  const [steps] = useState(() => onboardingSteps(accounts.length));
  // A resumed tour carries on at the step it was skipped from. That step can
  // be gone (an account added since, or a step the tour no longer has): start
  // over then.
  const [index, setIndex] = useState(() => Math.max(0, steps.indexOf(skippedAt)));
  // A step mid-way through something that must not be left (the storage
  // step's vault move): Back and Skip tour wait, as its Continue does.
  const [busy, setBusy] = useState(false);
  const pageRef = useRef(null);

  useLayoutEffect(() => {
    if (pageRef.current) pageRef.current.scrollTop = 0;
  }, [index]);

  const step = steps[index];
  const last = index === steps.length - 1;
  const back = () => setIndex(i => Math.max(i - 1, 0));
  // `arrival`: the mail arrival animation after the tour. Only a first account
  // added here has mail arriving; leaving the account for later, or a replay,
  // goes straight to the app.
  const finish = ({ arrival = true } = {}) => {
    setOnboardingComplete(true);
    onComplete?.({ arrival });
  };
  const next = () => (last ? finish({ arrival: false }) : setIndex(i => i + 1));

  return (
    <div ref={pageRef} className="onboarding-page" data-testid={`onboarding-${step}`}>
      <div className="onboarding-content">
      <header className="onboarding-header">
      {/* One back control for the whole flow rather than one per step, so it
          never moves between screens. Absent on the first step instead of
          disabled — there is nothing behind it. */}
      {index > 0 && (
        <button
          type="button"
          onClick={back}
          disabled={busy}
          data-testid="onboarding-back"
          data-nav-back=""
          aria-label={t('common.back')}
          className="flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs
                     text-mail-text-muted hover:text-mail-text hover:bg-mail-surface-hover transition-colors disabled:opacity-50"
        >
          <ArrowLeft size={14} />
          {t('common.back')}
        </button>
      )}

      {/* A bar rather than "Step 2 of 3" alone: where you are, at a glance.
          The words stay for screen readers. A one-screen replay has no
          progress to show. */}
      {steps.length > 1 && (
        <>
          <div className="onboarding-progress" role="progressbar" aria-valuemin={1} aria-valuemax={steps.length}
            aria-valuenow={index + 1} aria-label={t('onboarding.progress', { current: index + 1, total: steps.length })}>
            {steps.map((s, i) => <span key={s} data-state={i < index ? 'done' : i === index ? 'current' : 'todo'} />)}
          </div>
          <span className="sr-only" role="status">{t('onboarding.progress', { current: index + 1, total: steps.length })}</span>
        </>
      )}
      {/* None on the last step: its own way out (Continue, "I'll do this
          later") already finishes the tour. */}
      {!last && (
        <button
          type="button"
          onClick={() => skipOnboarding(step)}
          disabled={busy}
          data-testid="onboarding-skip"
          className="px-2 py-1.5 rounded-lg text-xs text-mail-text-muted hover:text-mail-text hover:bg-mail-surface-hover transition-colors disabled:opacity-50"
        >
          {t('onboarding.skipTour')}
        </button>
      )}
      </header>
      <div className={`onboarding-step onboarding-step-${step}`}>
      {step === 'splash'  && <Splash onContinue={next} />}
      {step === 'storage' && <StorageStep onContinue={next} onBusyChange={setBusy} />}
      {step === 'account' && <AccountStep onAdded={() => finish()} onSkip={() => finish({ arrival: false })} />}
      </div>
      </div>
    </div>
  );
}
