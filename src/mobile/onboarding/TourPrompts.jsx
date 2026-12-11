// Desktop's onboarding resume and refresh prompts (components/onboarding/OnboardingResumePrompt.jsx,
// OnboardingRefreshPrompt.jsx) on the phone, as one sheet over the list:
//   resume   the tour was skipped (Skip tour): offered on every launch until Continue, or "Don't
//            show this again" and close. Later closes it for this launch.
//   refresh  the install never saw the tour (it had accounts, so the launch marked it done): offered
//            once, marked seen as it shows.
// The marks are this phone's own (localStorage); Onboarding.jsx and App.jsx set them.
import React, { useEffect, useState } from 'react';
import { Button } from '../../components/ui/Button.jsx';
import Sheet from '../Sheet.jsx';
import { useT } from '../i18n.js';

const SKIPPED = 'mv-tour-skipped-at';
const RESUME_OFF = 'mv-tour-resume-off';
const AUTO = 'mv-tour-auto-completed';
const REFRESH_SEEN = 'mv-tour-refresh-seen';

const get = (k) => { try { return window.localStorage.getItem(k); } catch { return null; } };
const put = (k, v) => { try { window.localStorage.setItem(k, v); } catch { /* private mode */ } };
const drop = (k) => { try { window.localStorage.removeItem(k); } catch { /* private mode */ } };

/** Skip tour was pressed. */
export const markTourSkipped = () => put(SKIPPED, String(Date.now()));
/** The tour ran to its end: nothing to resume. */
export const markTourFinished = () => { drop(SKIPPED); put(REFRESH_SEEN, '1'); };
/** The launch marked the tour done without showing it (the install had accounts). */
export const markTourAutoCompleted = () => put(AUTO, '1');

function stored() {
  return {
    skippedAt: Number(get(SKIPPED)) || 0,
    resumeDismissed: get(RESUME_OFF) === '1',
    autoCompleted: get(AUTO) === '1',
    refreshSeen: get(REFRESH_SEEN) === '1',
  };
}

/** Which prompt shows: `'resume'`, `'refresh'` or null. Reads the stored marks when called bare. */
export function tourPrompt(s = stored()) {
  if (s.skippedAt && !s.resumeDismissed) return 'resume';
  if (s.autoCompleted && !s.refreshSeen) return 'refresh';
  return null;
}

export default function TourPrompts({ onTour }) {
  const t = useT();
  const [kind, setKind] = useState(() => tourPrompt());
  const [never, setNever] = useState(false);
  // Seen once shown, so a launch that quits without answering still counts (as on desktop).
  useEffect(() => { if (kind === 'refresh') put(REFRESH_SEEN, '1'); }, [kind]);
  if (!kind) return null;

  const close = () => {
    if (kind === 'resume' && never) put(RESUME_OFF, '1');
    setKind(null);
  };
  const go = () => {
    setKind(null);
    onTour?.();
  };
  const resume = kind === 'resume';
  const title = t(resume ? 'onboarding.resumeTitle' : 'onboarding.refreshTitle');
  return (
    <Sheet kind="sheet" label={title} onClose={close}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title">{title}</h2>
      <p className="mv-sheet__note">{t(resume ? 'onboarding.resumeDescription' : 'onboarding.refreshDescription')}</p>
      {resume && (
        <label className="mv-tour-prompt__never">
          <input type="checkbox" className="custom-checkbox" checked={never} onChange={(e) => setNever(e.target.checked)} />
          {t('onboarding.resumeNever')}
        </label>
      )}
      <div className="mv-tour-prompt__actions">
        <Button variant="secondary" size="touch" onClick={close}>{t(resume ? 'onboarding.resumeLater' : 'toast.dismiss')}</Button>
        <Button variant="primary" size="touch" onClick={go}>{t(resume ? 'onboarding.resumeContinue' : 'onboarding.refreshRestart')}</Button>
      </div>
    </Sheet>
  );
}
