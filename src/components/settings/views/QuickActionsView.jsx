// Settings > Appearance > Quick actions: parts of the page as views. The container
// (QuickActionsSettings.jsx) adds the scope, the surface tabs, the live samples drawn with the
// real list row, selection bar and wheel, layouts, palettes and labels.
//
// - QuickActionsView: the section's heading and description around its parts.
// - QuickActionPresetsView: other mail apps' action sets as cards (`presets`: `[{ id, labelKey }]`,
//   `active`: the set shown exactly, or null when changed since; `preview(id)`: its picture).
import React, { useId } from 'react';
import { ChoiceCards } from '../../ui/ChoiceCards';
import { useT } from './viewContext';
import '../../../styles/quick-actions.css';
import '../../../styles/settings-usability.css';
import '../../../styles/account-settings-navigation.css';

export function QuickActionsView({ description = null, children }) {
  const t = useT();
  return (
    <div className="settings-preference-group quick-actions-settings">
      <h4>{t("quickActions.title")}</h4>
      <p className="text-sm text-mail-text-muted">
        {description ?? t("quickActions.description")}
      </p>
      {children}
    </div>
  );
}

export function QuickActionPresetsView({ presets, active, onApply, preview = () => null }) {
  const t = useT();
  const id = useId();
  return <section className="quick-actions-presets" aria-labelledby={id}>
    <div className="quick-actions-presets-heading">
      <h5 id={id}>{t('quickActions.presets')}</h5>
      {!active && <span data-testid="quick-actions-preset-custom">{t('quickActions.preset.custom')}</span>}
    </div>
    <p className="text-xs text-mail-text-muted">{t('quickActions.presetHint')}</p>
    <ChoiceCards pressed label={t('quickActions.presets')} value={active} onChange={onApply}
      options={presets.map(preset => ({
        value: preset.id,
        label: t(preset.labelKey),
        preview: preview(preset.id),
      }))} />
  </section>;
}
