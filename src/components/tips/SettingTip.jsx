import React, { useState } from 'react';
import { Check, Undo2 } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { DesktopViewEnv } from '../settings/DesktopViewEnv';
import { Button } from '../ui/Button';
import { SettingsTabs } from '../ui/SettingsTabs';
import { TIP_SETTINGS, useTipContext, useTipValue } from './tipSettings';
import { TipPreview, useOwnPreviewData } from './TipPreview';

// A sample that holds controls of its own (the real list rows of the app window samples, the play
// and replay buttons, the backup check) sits under the option's button rather than in it, so no
// button nests in another; a click on it picks the option too, save on a control of the sample.
const OUTSIDE_THE_BUTTON = new Set(['sidebar', 'quickActions', 'pane', 'thread', 'theme', 'palette', 'list',
  'swipe', 'markRead', 'undoSend', 'notification', 'sound', 'backup']);
// The samples a person can use (play with the buttons, replay a swipe, play a sound): they are not
// hidden from assistive technology as a picture is.
const LIVE = new Set(['quickActions', 'swipe', 'sound']);
const GRID = { 2: 'grid grid-cols-2 gap-3', 3: 'grid grid-cols-3 gap-3' };

/** Sets a tip setting; a write that answers with a promise is done when it settles (the app icon). */
function run(action, onDone, onFail) {
  const result = action();
  if (typeof result?.then === 'function') result.then(onDone, onFail);
  else onDone();
}

const labelOf = (t, option) => (option.labelKey ? t(option.labelKey) : option.label);

/**
 * One group of a tip: its line above, and its options, each a full-width sample (`columns`: that
 * many to a row). `failed`: its last change could not be made (the setting's `errorKey` says so).
 */
function TipGroup({ group, ctx, data, onApplied, failed, onFailed }) {
  const t = useT();
  const entry = TIP_SETTINGS[group.setting];
  const value = useTipValue(group.setting);
  const hintVars = entry.hintVars?.(ctx, t);
  const apply = (option) => {
    onFailed(null);
    run(() => entry.write(option.value), () => onApplied(option), () => onFailed(group.setting));
  };
  return (
    <div data-testid="tip-group" data-setting={group.setting} className="mb-4">
      {group.introKey && <p className="mb-2 text-[13px] font-semibold text-mail-text">{t(group.introKey)}</p>}
      <div data-testid="tip-cards" className={GRID[group.columns] || 'flex flex-col gap-3'}>
        {group.options.map((option) => {
          const on = option.value === value;
          const refusal = entry.refusal?.(option.value, ctx) || null;
          const disabled = !!refusal;
          const outside = OUTSIDE_THE_BUTTON.has(option.preview);
          const preview = option.preview && (
            <span data-testid="tip-preview" data-kind={option.preview} aria-hidden={LIVE.has(option.preview) ? undefined : 'true'}
              className={`block px-1 pb-1 ${outside && !disabled ? 'cursor-pointer' : ''}`}
              onClick={outside && !disabled ? () => apply(option) : undefined}>
              <TipPreview kind={option.preview} setting={group.setting} value={option.value} disabled={disabled} data={data} ctx={ctx} />
            </span>
          );
          return (
            <div key={String(option.value)} data-testid="tip-card"
              className={`rounded-[14px] border bg-mail-surface overflow-hidden transition-colors
                ${on ? 'border-mail-accent ring-1 ring-mail-accent' : `border-mail-border ${disabled ? 'opacity-50' : 'hover:border-mail-border-strong'}`}`}>
              <button type="button" data-testid="tip-option" data-setting={group.setting} data-value={String(option.value)}
                aria-pressed={on} disabled={disabled} onClick={() => apply(option)}
                className="block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-mail-accent disabled:cursor-default">
                <span className="flex items-baseline gap-2 px-3.5 py-2.5">
                  <b className="text-sm text-mail-text">{labelOf(t, option)}</b>
                  {(refusal || option.hintKey) && (
                    <span className="text-xs text-mail-text-muted">{refusal ? t(refusal) : t(option.hintKey, hintVars)}</span>
                  )}
                  {on && <Check size={15} aria-hidden="true" className="ml-auto self-center shrink-0 text-mail-accent-text" />}
                </span>
                {!outside && preview}
              </button>
              {outside && preview}
            </div>
          );
        })}
      </div>
      {failed && entry.errorKey && <p role="alert" className="mt-2 text-xs text-mail-danger">{t(entry.errorKey)}</p>}
    </div>
  );
}

/**
 * A customization tip: one or more groups of options (src/data/tips.js
 * `groups`), each option a full-width sample drawn by the app's own preview
 * over the person's own mail. A click applies it at once; Reset puts every
 * setting the tip touches back to a new install's. An option the app cannot
 * take now is off and says why, its sample drawn as it would look (Settings
 * does the same). A tip with `tabs` shows its groups one at a time under the
 * settings tab row, each group's `tabKey` its tab.
 */
export function SettingTip({ tip, onOpenSettings }) {
  const t = useT();
  const ctx = useTipContext();
  const data = useOwnPreviewData();
  const [applied, setApplied] = useState(null);
  const [failed, setFailed] = useState(null);
  const groups = tip.groups.filter((group) => TIP_SETTINGS[group.setting].available?.(ctx) ?? true);
  const [tab, setTab] = useState(() => groups[0]?.setting);
  // With one setting, the option it has now; with several, the one last picked here.
  const first = useTipValue(tip.groups[0].setting);
  const named = tip.groups.length === 1 ? tip.groups[0].options.find((option) => option.value === first) : applied;
  const reset = () => {
    setFailed(null);
    for (const group of tip.groups) run(() => TIP_SETTINGS[group.setting].reset(), () => {}, () => setFailed(group.setting));
    setApplied(null);
  };
  const groupOf = (group) => (
    <TipGroup key={group.setting} group={group} ctx={ctx} data={data} onApplied={setApplied}
      failed={failed === group.setting} onFailed={setFailed} />
  );
  const open = groups.find((group) => group.setting === tab) || groups[0];
  return (
    <div data-testid="tip-options" className="text-sm text-mail-text leading-relaxed">
      {tip.introKey && <p className="mb-3">{t(tip.introKey)}</p>}
      <DesktopViewEnv>
        {tip.tabs && open ? (
          <div className="tip-tabs">
            <SettingsTabs tabs={groups.map((group) => ({ id: group.setting, label: t(group.tabKey) }))} value={open.setting}
              onChange={setTab} label={t(tip.titleKey)}>
              {groupOf(open)}
            </SettingsTabs>
          </div>
        ) : groups.map(groupOf)}
      </DesktopViewEnv>
      <div className="flex flex-wrap items-center gap-2.5 mt-2 mb-1 text-[12.5px]">
        {named && (
          <span data-testid="tip-applied" className="inline-flex items-center gap-1.5 text-mail-success">
            <Check size={14} aria-hidden="true" />{t('tips.isOn', { name: labelOf(t, named) })}
          </span>
        )}
        <Button variant="secondary" size="sm" data-testid="tip-reset" onClick={reset}>
          <Undo2 size={14} aria-hidden="true" />{t('common.reset')}
        </Button>
        {tip.settingsAt && (
          <Button variant="link" size="sm" data-testid="tip-more-settings" onClick={() => onOpenSettings?.(tip.settingsAt)}>
            {t('tips.moreInSettings')}
          </Button>
        )}
      </div>
    </div>
  );
}
