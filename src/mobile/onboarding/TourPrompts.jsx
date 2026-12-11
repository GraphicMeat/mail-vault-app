// Desktop's onboarding resume prompt (components/onboarding/OnboardingResumePrompt.jsx) on the
// phone, as a sheet over the list: the tour was skipped (Skip tour), so it is offered on every
// launch until Continue, or "Don't show this again" and close. Later closes it for this launch.
// Desktop's refresh prompt is gone (Rokas, 2026-12-11), so the phone has none either.
// The marks are this phone's own (localStorage); Onboarding.jsx sets them.
import React, { useState } from 'react';
import { Button } from '../../components/ui/Button.jsx';
import Sheet from '../Sheet.jsx';
import { useT } from '../i18n.js';

const SKIPPED = 'mv-tour-skipped-at';
const RESUME_OFF = 'mv-tour-resume-off';

const get = (k) => { try { return window.localStorage.getItem(k); } catch { return null; } };
const put = (k, v) => { try { window.localStorage.setItem(k, v); } catch { /* private mode */ } };
const drop = (k) => { try { window.localStorage.removeItem(k); } catch { /* private mode */ } };

/** Skip tour was pressed. */
export const markTourSkipped = () => put(SKIPPED, String(Date.now()));
/** The tour ran to its end: nothing to resume. */
export const markTourFinished = () => drop(SKIPPED);

function stored() {
  return {
    skippedAt: Number(get(SKIPPED)) || 0,
    resumeDismissed: get(RESUME_OFF) === '1',
  };
}

/** Whether the resume prompt shows. Reads the stored marks when called bare. */
export function tourPrompt(s = stored()) {
  return !!s.skippedAt && !s.resumeDismissed;
}

export default function TourPrompts({ onTour }) {
  const t = useT();
  const [open, setOpen] = useState(() => tourPrompt());
  const [never, setNever] = useState(false);
  if (!open) return null;

  const close = () => {
    if (never) put(RESUME_OFF, '1');
    setOpen(false);
  };
  const go = () => {
    setOpen(false);
    onTour?.();
  };
  const title = t('onboarding.resumeTitle');
  return (
    <Sheet kind="sheet" label={title} onClose={close}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title">{title}</h2>
      <p className="mv-sheet__note">{t('onboarding.resumeDescription')}</p>
      <label className="mv-tour-prompt__never">
        <input type="checkbox" className="custom-checkbox" checked={never} onChange={(e) => setNever(e.target.checked)} />
        {t('onboarding.resumeNever')}
      </label>
      <div className="mv-tour-prompt__actions">
        <Button variant="secondary" size="touch" onClick={close}>{t('onboarding.resumeLater')}</Button>
        <Button variant="primary" size="touch" onClick={go}>{t('onboarding.resumeContinue')}</Button>
      </div>
    </Sheet>
  );
}
