import React from 'react';
import { MoreVertical } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';

/** The three dots of a minimized window: a mouse drags the stack by them, arrow keys step it (hooks/useBubbleDrag.js). */
export function BubbleGrip() {
  const t = useT();
  const lift = useSettingsStore(s => s.bubblesLift);
  return <div role="slider" tabIndex={0} aria-orientation="vertical" aria-label={t('bubbles.move')} title={t('bubbles.move')}
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(lift * 100)}
    className="bubble-grip" data-bubble-grip="" data-testid="bubble-grip">
    <MoreVertical size={16} aria-hidden="true" />
  </div>;
}
