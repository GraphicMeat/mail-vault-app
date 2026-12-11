import React from 'react';
import { Sparkles } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useLifecycleStore } from '../../stores/lifecycleStore';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { Z } from '../ui/layers';

/**
 * "Leave this lesson?": asked the one time a person leaves a lesson with tabs before trying any of
 * them (lifecycleStore `leaveLesson`). Stay keeps the lesson and its called-out tab bar; Leave goes
 * where they were going. Escape, the backdrop and the X are Stay.
 */
export function LessonLeaveDialog() {
  const t = useT();
  const asking = useLifecycleStore((s) => !!s.leaveAsk);
  const answer = (choice) => useLifecycleStore.getState().answerLeave(choice);
  return (
    <Dialog open={asking} portal z={Z.alert} onClose={() => answer('stay')} size="sm"
      title={t('tips.leave.title')} description={t('tips.leave.body')} closeLabel={t('tips.leave.stay')}
      data-testid="lesson-leave"
      icon={(
        <div className="w-10 h-10 rounded-full flex items-center justify-center bg-mail-accent-tint text-mail-accent-text">
          <Sparkles size={18} aria-hidden="true" />
        </div>
      )}
      footer={(
        <>
          <Button variant="secondary" size="lg" className="flex-1" data-testid="lesson-leave-go" onClick={() => answer('leave')}>
            {t('tips.leave.go')}
          </Button>
          <Button variant="primary" size="lg" className="flex-1" data-autofocus data-testid="lesson-leave-stay" onClick={() => answer('stay')}>
            {t('tips.leave.stay')}
          </Button>
        </>
      )} />
  );
}
