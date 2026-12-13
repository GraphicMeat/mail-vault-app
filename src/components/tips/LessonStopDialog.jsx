import React from 'react';
import { Sparkles } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useLifecycleStore } from '../../stores/lifecycleStore';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { Z } from '../ui/layers';

/**
 * "Stop the daily lessons?", asked by a lesson's "Stop these tips" (lifecycleStore `askStop`):
 * what the lessons are for, that every lesson stays in Settings > Help > Lessons, and three
 * answers (`answerStop`): every lesson now (the first choice), stop them, or keep one a day.
 * Escape, the backdrop and the X keep one a day.
 */
export function LessonStopDialog() {
  const t = useT();
  const asking = useLifecycleStore((s) => s.stopAsk);
  const answer = (choice) => { void useLifecycleStore.getState().answerStop(choice); };
  return (
    <Dialog open={asking} portal z={Z.alert} onClose={() => answer('keep')} size="md"
      title={t('tips.stopAsk.title')} description={t('tips.stopAsk.body')} closeLabel={t('tips.stopAsk.keep')}
      data-testid="lessons-stop"
      icon={(
        <div className="w-10 h-10 rounded-full flex items-center justify-center bg-mail-accent-tint text-mail-accent-text">
          <Sparkles size={18} aria-hidden="true" />
        </div>
      )}
      footer={(
        <div className="w-full flex flex-col gap-3">
          <p data-testid="lessons-stop-settings" className="m-0 text-sm text-mail-text-muted">{t('tips.stopAsk.settings')}</p>
          <Button variant="primary" size="lg" className="w-full" data-autofocus data-testid="lessons-stop-all" onClick={() => answer('all')}>
            {t('tips.stopAsk.all')}
          </Button>
          <div className="flex gap-3">
            <Button variant="secondary" size="lg" className="flex-1" data-testid="lessons-stop-confirm" onClick={() => answer('stop')}>
              {t('tips.stopAsk.stop')}
            </Button>
            <Button variant="secondary" size="lg" className="flex-1" data-testid="lessons-stop-keep" onClick={() => answer('keep')}>
              {t('tips.stopAsk.keep')}
            </Button>
          </div>
        </div>
      )} />
  );
}
