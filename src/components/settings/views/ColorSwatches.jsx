import React from 'react';
import { useT } from './viewContext';

/**
 * A row of colour dots, one pressed, and Reset while `onReset` is given. `label` names the group
 * and prefixes each dot's accessible name (`label: #rrggbb`).
 */
export function ColorSwatches({ label, colors, color, onColor, onReset }) {
  const t = useT();
  return (
    <div role="group" aria-label={label} className="flex items-center gap-2 flex-wrap">
      {colors.map(option => {
        const isSelected = color === option;
        return (
          <button
            type="button"
            key={option}
            onClick={() => onColor(option)}
            className={`w-7 h-7 rounded-full transition-all ${
              isSelected ? 'ring-2 ring-offset-2 ring-offset-mail-bg' : 'hover:scale-110'
            }`}
            style={{
              backgroundColor: option,
              '--tw-ring-color': option
            }}
            title={option}
            aria-label={`${label}: ${option}`} aria-pressed={isSelected}
          />
        );
      })}
      {onReset && (
        <button
          type="button"
          onClick={onReset}
          className="text-xs text-mail-text-muted hover:text-mail-text transition-colors ml-1"
          title={t('common.resetToDefault')}
        >
          {t('common.reset')}
        </button>
      )}
    </div>
  );
}
