import React from 'react';
import { useSelectionStore } from '../stores/selectionStore';
import { useT } from '../i18n/index.js';

export function ReadDelayProgress() {
  const progress = useSelectionStore(s => s.markReadProgress);
  if (!progress) return null;
  return <ReadDelayBar durationMs={Math.max(0, progress.endsAt - progress.startedAt)} />;
}

/** The bar that fills over `durationMs` while an open message waits to count as read. Also drawn by tip 8's sample. */
export function ReadDelayBar({ durationMs }) {
  const t = useT();
  return (
    <div
      role="progressbar"
      aria-label={t('viewer.markingAsRead')}
      aria-valuemin="0"
      aria-valuemax="100"
      className="read-delay-progress"
      style={{ '--read-delay-duration': `${durationMs}ms` }}
    >
      <span />
    </div>
  );
}
