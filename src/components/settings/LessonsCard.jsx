// Settings > Help > Lessons (desktop only: the phone has no daily tips). Every lesson (daily tip,
// src/data/tips.js) as a row: its still, its number and title. A row delivers that lesson now into
// the lessons' thread ("MailVault onboarding", in All inboxes and the top account's inbox) and opens
// it in the reader, live (lifecycleStore `pickTip`), and closes Settings. Under the list, the quiz ("Set it all up now", in the
// reader as from a lesson's footer), `children` (Replay the tour) and "Start the lessons again",
// which asks inline and then restarts the daily delivery: lesson 1 now, then one a day. The
// settings the lessons changed stay as they are.
import React, { useState } from 'react';
import { BookOpen, Check, RotateCcw, Sparkles } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useLifecycleStore, runLessonAction } from '../../stores/lifecycleStore';
import { TIPS } from '../../data/tips.js';
import { Button } from '../ui/Button';
import { SettingsCard } from '../ui/SettingsForm';
import { DesktopNoticeCard } from './views/DesktopNoticeView';

export function LessonsCard({ onClose, onLessonAction, children }) {
  const t = useT();
  const [asking, setAsking] = useState(false);
  const [done, setDone] = useState(false);
  // The phone has no lessons (no daily tips): the card says so, Replay the tour stays.
  if (import.meta.env.ARIA_PHONE) return <>
    <DesktopNoticeCard feature={t('settings.lessons.title')} icon={BookOpen} />
    {children && <SettingsCard>{children}</SettingsCard>}
  </>;
  // In the Settings window the reader is in the main window: `onLessonAction` hands it over there
  // (and closes this window). Inline, it runs here and Settings closes.
  const go = (action) => {
    if (onLessonAction) { onLessonAction(action); return; }
    runLessonAction(action);
    onClose?.();
  };
  const open = (n) => go(`lesson:${n}`);
  const quiz = () => go('quiz');
  const restart = async () => {
    setAsking(false);
    await useLifecycleStore.getState().restartTips();
    setDone(true);
  };
  return (
    <SettingsCard icon={BookOpen} headingClassName="mb-1" title={t('settings.lessons.title')} data-testid="settings-lessons"
      data-settings-section="lessons">
      <p className="text-sm text-mail-text-muted mb-3">{t('settings.lessons.hint')}</p>
      <ol className="m-0 p-0 list-none grid grid-cols-1 sm:grid-cols-2 gap-1">
        {TIPS.map((tip) => (
          <li key={tip.n}>
            <button type="button" data-testid="lesson-row" onClick={() => open(tip.n)}
              className="w-full flex items-center gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-mail-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent">
              <img src={tip.still} alt="" aria-hidden="true" width={48} height={33} decoding="async"
                className="flex-none w-12 h-[33px] rounded object-cover bg-mail-bg border border-mail-border" />
              <span className="flex-none w-5 text-right text-xs tabular-nums text-mail-text-muted">{tip.n}</span>
              <span className="flex-1 min-w-0 text-sm text-mail-text">{t(tip.titleKey)}</span>
            </button>
          </li>
        ))}
      </ol>
      <button type="button" data-testid="lessons-quiz" onClick={quiz}
        className="mt-2 inline-flex items-center gap-1.5 rounded px-2 py-1 text-sm font-medium text-mail-accent-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent">
        <Sparkles size={14} aria-hidden="true" />{t('tips.quizLink')}
      </button>
      <div className="mt-4 pt-3 border-t border-mail-border space-y-3">
        {children}
        <div className="flex items-center justify-between gap-3 py-2">
          <div>
            <div className="font-medium text-mail-text">{t('settings.lessons.restart')}</div>
            <div className="text-sm text-mail-text-muted">{t('settings.lessons.restartHint')}</div>
          </div>
          <Button variant="subtle" data-testid="lessons-restart" onClick={() => { setDone(false); setAsking(true); }} disabled={asking}>
            <RotateCcw size={16} />
            {t('settings.lessons.restartButton')}
          </Button>
        </div>
        {asking && (
          <div data-testid="lessons-restart-confirm" role="group" aria-label={t('settings.lessons.restart')}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-mail-border bg-mail-surface px-3 py-2 text-sm">
            <span className="flex-1 min-w-[14rem] text-mail-text">{t('settings.lessons.restartConfirm')}</span>
            <Button variant="secondary" size="sm" onClick={() => setAsking(false)}>{t('common.cancel')}</Button>
            <Button variant="primary" size="sm" data-testid="lessons-restart-yes" onClick={restart}>{t('settings.lessons.restartButton')}</Button>
          </div>
        )}
        {done && (
          <p data-testid="lessons-restart-done" role="status" className="flex items-center gap-1.5 text-sm text-mail-success">
            <Check size={14} aria-hidden="true" />{t('settings.lessons.restarted')}
          </p>
        )}
      </div>
    </SettingsCard>
  );
}
