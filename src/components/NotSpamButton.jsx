import React from 'react';

// Not spam at one click, for a bar whose mode keeps its actions behind a menu or
// a wheel. An inline bar already shows it first (withNotSpam).
export function NotSpamButton({ config, descriptors, labelled = false, onActionStart }) {
  const descriptor = config.mode !== 'inline' && descriptors.find(item => item.action === 'notSpam' && !item.hidden);
  if (!descriptor) return null;
  const { Icon, label } = descriptor;
  return (
    <button type="button" className="quick-action-button not-spam-button" data-testid="not-spam-button"
      aria-label={label} title={label} disabled={!!descriptor.disabled}
      onClick={event => {
        event.stopPropagation();
        onActionStart?.(event, event.currentTarget, { id: descriptor.id, action: descriptor.action });
        descriptor.onActivate(event);
      }}>
      <Icon size={15} aria-hidden="true" />
      {labelled && <span>{label}</span>}
    </button>
  );
}
