import React from 'react';
import { useT } from './viewContext';

/**
 * A row of colour dots, one pressed, and Reset while `onReset` is given. `label` names the group
 * and prefixes each dot's accessible name (`label: #rrggbb`). A palette of more than 12 (the account
 * colours: 12 hues by tone, utils/accountAvatar.js) is a grid 12 across, 6 on a narrow screen, so
 * each tone stays a row; its dots shrink to fit a narrow pane, Reset under them.
 */
export function ColorSwatches({ label, colors, color, onColor, onReset }) {
  const t = useT();
  return (
    <div role="group" aria-label={label} className={colors.length > 12 ? 'grid grid-cols-6 sm:grid-cols-12 gap-2 max-w-[432px] items-center justify-items-center' : 'flex items-center gap-2 flex-wrap'}>
      {colors.map(option => {
        const isSelected = color === option;
        return (
          <button
            type="button"
            key={option}
            onClick={() => onColor(option)}
            className={`${colors.length > 12 ? 'w-full max-w-7 aspect-square' : 'w-7 h-7'} rounded-full transition-all ${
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
          className={`text-xs text-mail-text-muted hover:text-mail-text transition-colors ml-1${colors.length > 12 ? ' col-span-full justify-self-start min-h-7' : ''}`}
          title={t('common.resetToDefault')}
        >
          {t('common.reset')}
        </button>
      )}
    </div>
  );
}
