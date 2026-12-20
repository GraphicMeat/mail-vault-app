// Settings' Regular tier as views, shared by both apps: the curated pages (Appearance, Mail), the
// "Show advanced settings" switch, the line under a Regular page that says how much more Advanced
// has, and the banner over an Advanced page opened from a search in Regular (a peek). Desktop:
// settings/regular/RegularSettings.jsx and SettingsPage.jsx; phone: src/mobile/settings/Regular.jsx
// and src/mobile/Settings.jsx. Each Regular row is the same setting (same label key, same store
// setter) as its row on the full page, so search lands on it in either tier.
import React from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { SettingRow } from '../../ui/SettingRow';
import { SegmentedChoice } from '../../ui/SegmentedChoice';
import { ToggleSwitch } from '../../ui/ToggleSwitch';
import { SettingsCard, SettingsPageLayout } from '../../ui/SettingsForm';
import { LOCALES } from '../../../i18n/languages.js';
import { advancedCount, advancedSections } from '../settingsManifest';
import { TextSizeChoiceView } from './TextSettingsView';
import { SEND_DELAY_OPTIONS } from './BehaviorView';
import { useT, useViewEnv } from './viewContext';

/** The "Show advanced settings" switch under the settings menu. `hint`: its one-line summary. */
export function AdvancedToggle({ on, onChange, hint = true, className = '' }) {
  const t = useT();
  return (
    <div className={`settings-mode-toggle ${className}`}>
      <span className="settings-mode-toggle-copy">
        <span>{t('settings.mode.showAdvanced')}</span>
        {hint && <small>{t('settings.mode.showAdvancedHint')}</small>}
      </span>
      <ToggleSwitch label={t('settings.mode.showAdvanced')} active={on} onClick={() => onChange(!on)} />
    </div>
  );
}

/**
 * The "Advanced" tag on a page or a search result only Advanced shows. Hidden from assistive tech
 * so the item's name stays the page's: the item names it (`id`) as its description instead.
 */
export function AdvancedTag({ id }) {
  const t = useT();
  return <span id={id} className="settings-adv-tag" aria-hidden="true">{t('settings.mode.advancedTag')}</span>;
}

/**
 * "N more in Advanced settings" under a Regular page (`pageId`), with the sections that hold them
 * on desktop; the phone (`phone`) counts its own settings and names no sections. Turns Advanced on
 * (`onEnable`), staying on the page. Nothing when the page has nothing more.
 */
export function MoreInAdvanced({ pageId, onEnable, phone = false }) {
  const t = useT();
  const { locale } = useViewEnv();
  const count = advancedCount(pageId, phone);
  if (!count) return null;
  const names = phone ? [] : advancedSections(pageId).map(({ sectionKey }) => t(sectionKey));
  const text = names.length
    ? t('settings.mode.moreInAdvancedIn', { count, sections: new Intl.ListFormat(locale, { type: 'unit', style: 'short' }).format(names) })
    : t('settings.mode.moreInAdvanced', { count });
  return (
    <button type="button" className="settings-more-advanced" onClick={onEnable}>
      <SlidersHorizontal size={14} aria-hidden="true" />
      <span>{text}</span>
    </button>
  );
}

/**
 * Over a page opened in Regular from an Advanced search result: why it is full, and Keep (`onKeep`).
 * `messageKey`: the line, another one for Settings opened in Advanced for one visit (a lesson's link).
 */
export function AdvancedPeekBanner({ onKeep, messageKey = 'settings.mode.peekBanner' }) {
  const t = useT();
  return (
    <div className="settings-peek-banner" role="status">
      <SlidersHorizontal size={15} aria-hidden="true" />
      <span className="settings-peek-banner-text">{t(messageKey)}</span>
      <button type="button" onClick={onKeep}>{t('settings.mode.keepAdvanced')}</button>
    </div>
  );
}

/**
 * Regular Appearance: theme (`themes`, `theme`, `onTheme`; `drawn`: the theme a swatch shows),
 * palette (`palettes`, `palette`, `onPalette`), text size (`scales`, `textScale`, `onTextScale`)
 * and language (`language`, `onLanguage`). `children`: under the card (MoreInAdvanced).
 */
export function RegularAppearanceView({ themes, theme, drawn = theme, onTheme, palettes, palette, onPalette,
  scales, textScale, onTextScale, language, onLanguage, children }) {
  const t = useT();
  const themeLabel = value => (value === 'system' ? t('settings.section.system') : t(`settings.colors.${value}`));
  const swatchTheme = drawn === 'light' ? 'light' : 'dark';
  // Custom needs its editor, on the full page: listed here only while it is the one in use.
  const shown = palettes.filter(value => value !== 'custom' || value === palette);
  return (
    <SettingsPageLayout className="regular-settings">
      <SettingsCard>
        <SettingRow label={t('settings.appearance.theme')}>
          <SegmentedChoice label={t('settings.appearance.theme')} value={theme} onChange={onTheme}
            options={themes.map(value => ({ value, label: themeLabel(value) }))} />
        </SettingRow>
        <SettingRow label={t('settings.colors.palette')}>
          <div role="group" className="regular-palette-swatches">
            {shown.map(value => (
              <button key={value} type="button" aria-label={t(`settings.colors.${value}`)} title={t(`settings.colors.${value}`)}
                aria-pressed={palette === value} onClick={() => onPalette(value)}>
                <span className="regular-palette-swatch" data-theme={swatchTheme} data-palette={value} aria-hidden="true" />
              </button>
            ))}
          </div>
        </SettingRow>
        <SettingRow label={t('settings.text.size')}>
          <TextSizeChoiceView label={t('settings.text.size')} value={textScale} onChange={onTextScale} scales={scales} />
        </SettingRow>
        <SettingRow label={t('settings.tab.language')}>
          <select value={language || 'en'} onChange={event => onLanguage(event.target.value)}>
            {LOCALES.map(l => <option key={l.code} value={l.code}>{l.native}</option>)}
          </select>
        </SettingRow>
      </SettingsCard>
      {children}
    </SettingsPageLayout>
  );
}

/**
 * Regular Mail: new-mail notifications (`notifications`: `{ label, on, onChange, disabled }`), the
 * sound (`sound`: `{ kind: 'choice', value, sounds, onChange }`, `{ kind: 'switch', on, onChange }`
 * or null) and the send delay (`sendDelay`, `onSendDelay`). `notice`: under the notifications row;
 * `defaultMailApp`: desktop's row; `children`: under the card (MoreInAdvanced).
 */
export function RegularMailView({ notifications, sound = null, sendDelay, onSendDelay, sendDelayHint, notice = null, defaultMailApp = null, dailyTips = null, children }) {
  const t = useT();
  const delay = sendDelay ?? 0;
  return (
    <SettingsPageLayout className="regular-settings">
      <SettingsCard>
        <SettingRow label={notifications.label}>
          <ToggleSwitch label={notifications.label} active={notifications.on} disabled={notifications.disabled}
            onClick={() => notifications.onChange(!notifications.on)} />
        </SettingRow>
        {notice}
        {sound?.kind === 'choice' && (
          <SettingRow label={t('settings.notifications.newEmailSound')} preview={sound.preview}>
            <select value={sound.value} onChange={event => sound.onChange(event.target.value)}>
              <option value="none">{t('settings.notifications.soundOff')}</option>
              {sound.sounds.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </SettingRow>
        )}
        {sound?.kind === 'switch' && (
          <SettingRow label={t('settings.notifications.newEmailSound')}>
            <ToggleSwitch label={t('settings.notifications.newEmailSound')} active={sound.on} onClick={() => sound.onChange(!sound.on)} />
          </SettingRow>
        )}
        <SettingRow label={t('settings.behavior.sendDelay')} description={sendDelayHint ?? t('settings.behavior.delayOutgoingEmailsSoCan')}>
          <select value={delay} onChange={event => onSendDelay(Number(event.target.value))}>
            {SEND_DELAY_OPTIONS.map(([value, key]) => <option key={value} value={value}>{t(key)}</option>)}
            {/* A delay stored elsewhere (an older phone choice) stays listed. */}
            {!SEND_DELAY_OPTIONS.some(([value]) => value === delay) && <option value={delay}>{t('common.secondCount', { count: delay })}</option>}
          </select>
        </SettingRow>
      </SettingsCard>
      {defaultMailApp}
      {dailyTips}
      {children}
    </SettingsPageLayout>
  );
}
