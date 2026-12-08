// Settings > Appearance as a view: its section tabs and the intro, around the section the app
// renders (`children`). Desktop: AppearanceSettings.jsx; phone: src/mobile/settings/Appearance.jsx.
import React from 'react';
import { SettingsTabs } from '../../ui/SettingsTabs';
import { useT } from './viewContext';
import '../../../styles/settings-usability.css';

export const APPEARANCE_SECTIONS = [
  { id: 'colors', key: 'colors' },
  { id: 'text', key: 'text' },
  { id: 'window', key: 'window' },
  { id: 'sidebar', key: 'sidebar' },
  { id: 'message-list', key: 'messageList' },
  { id: 'reading', key: 'reading' },
  { id: 'date-time', key: 'dateTime' },
  { id: 'quick-actions', key: 'quickActions' },
];
// Old section ids that still arrive as deep links. `layout` was one tab of 14 rows; the sidebar's
// part of it is the biggest. Language is General's now: the caller redirects before asking here.
const MOVED = { layout: 'sidebar' };
export const validAppearanceSection = value => {
  const id = MOVED[value] || value;
  return APPEARANCE_SECTIONS.some(section => section.id === id) ? id : 'colors';
};

export function AppearanceView({ section, onSectionChange, children }) {
  const t = useT();
  return (
    <SettingsTabs tabs={APPEARANCE_SECTIONS.map(({ id, key }) => ({ id, label: key === 'quickActions' ? t('quickActions.title') : t(`settings.appearance.section.${key}`) }))}
      value={section} onChange={onSectionChange} label={t('settings.appearance.appearance')}>
      <div className="appearance-settings">
        {/* Quick actions draws the person's own mail, not samples. */}
        {section !== 'quick-actions' && <p className="appearance-preview-intro">{t('settings.preview.intro')}</p>}
        {children}
      </div>
    </SettingsTabs>
  );
}
