import React from 'react';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { DEFAULT_SHORTCUTS } from '../../utils/defaultShortcuts';
import { ACTION_LABELS, parseKeybinding } from '../ShortcutsModal';
import { lessonSettingsRequest } from '../settings/settingsManifest';
import { Button } from '../ui/Button';

// The tone of a warning sign's dot (lesson 24), as the email's own signs are coloured.
const TONE = { danger: 'bg-mail-danger', warning: 'bg-mail-warning', accent: 'bg-mail-accent' };
const CARD = 'rounded-lg border border-mail-border bg-mail-surface px-3 py-2';

/**
 * Opens search as the "/" shortcut does (useAppShortcuts `focusSearch`): its field, or the list's
 * Search button when the field is not shown. `filters`: then the Search Filters panel, once its
 * button is there (the panel renders a frame or two after the search opens); an open one stays open.
 */
export function openSearch({ filters = false } = {}) {
  const find = (id) => document.querySelector(`[data-testid="${id}"]`);
  const input = find('mail-search-input');
  if (input) input.focus();
  else find('mail-search-toggle')?.click();
  if (!filters) return;
  let tries = 0;
  const step = () => {
    const toggle = find('search-filters-toggle');
    if (toggle) {
      if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
      return;
    }
    tries += 1;
    if (tries < 30) requestAnimationFrame(step);
  };
  step();
}

/** One shortcut as lesson 14 lists it: its keys as bound now (a changed one too), and its name. */
function ShortcutKey({ action, bindings }) {
  const keys = parseKeybinding(bindings?.[action] || DEFAULT_SHORTCUTS[action]);
  return (
    <li data-testid="tip-key" className="flex items-center gap-2.5 text-[13px]">
      <span className="flex-none flex gap-1">
        {keys.map((key, i) => (
          <kbd key={i} className="min-w-[24px] h-6 px-1.5 inline-flex items-center justify-center text-xs font-mono font-medium text-mail-text bg-mail-surface border border-mail-border rounded-md">{key}</kbd>
        ))}
      </span>
      <span className="text-mail-text-muted">{ACTION_LABELS()[action] || action}</span>
    </li>
  );
}

/**
 * The explaining part of a lesson (src/data/tips.js), in this order: its keys (`keys`, shortcut
 * actions), its operator chips (`chips`: `{ code, meaningKey }`, the code as typed), its points
 * (`points`: `{ titleKey, textKey }`) and a muted note (`noteKey`). Nothing when it has none.
 */
export function LessonPoints({ tip, testId }) {
  const t = useT();
  const bindings = useSettingsStore((s) => s.keyboardShortcuts);
  if (!tip.keys && !tip.chips && !tip.points && !tip.noteKey) return null;
  return (
    <div data-testid={testId} className="mb-3">
      {tip.keys && (
        <ul className="m-0 mb-3 p-0 list-none grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5">
          {tip.keys.map((action) => <ShortcutKey key={action} action={action} bindings={bindings} />)}
        </ul>
      )}
      {tip.chips && (
        <ul className="m-0 mb-3 p-0 list-none flex flex-wrap gap-1.5">
          {tip.chips.map((chip) => (
            <li key={chip.code} data-testid="tip-chip" className="inline-flex items-baseline gap-1.5 rounded-md border border-mail-border bg-mail-surface px-2 py-0.5 text-xs">
              <code className="font-mono text-mail-text">{chip.code}</code>
              <span className="text-mail-text-muted">{t(chip.meaningKey)}</span>
            </li>
          ))}
        </ul>
      )}
      {tip.points && (
        <ul className="m-0 mb-3 p-0 list-none grid gap-2">
          {tip.points.map((point) => (
            <li key={point.titleKey} data-testid="tip-point" className={CARD}>
              <b className="block text-sm font-semibold text-mail-text">{t(point.titleKey)}</b>
              <span className="text-[13px] text-mail-text-muted">{t(point.textKey)}</span>
            </li>
          ))}
        </ul>
      )}
      {tip.noteKey && <p data-testid="tip-note" className="mb-3 text-[13px] text-mail-text-muted">{t(tip.noteKey)}</p>}
    </div>
  );
}

/** A group's warning signs (lesson 24): each sign's dot in its tone, its name and what it means. */
export function LessonSigns({ points }) {
  const t = useT();
  if (!points?.length) return null;
  return (
    <ul className="m-0 mb-3 p-0 list-none grid gap-2">
      {points.map((point) => (
        <li key={point.titleKey} data-testid="tip-sign" className={CARD}>
          <b className="flex items-center gap-1.5 text-sm font-semibold text-mail-text">
            <span aria-hidden="true" className={`flex-none w-2 h-2 rounded-full ${TONE[point.tone] || TONE.accent}`} />{t(point.titleKey)}
          </b>
          <span className="text-[13px] text-mail-text-muted">{t(point.textKey)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * A lesson that explains and changes no setting itself (no `groups`): what it is about
 * (`whatKey`), its keys, chips, points and note (LessonPoints), a closing line (`extraKey`), and
 * its buttons (`actions`, each `{ kind, labelKey, at? }`): `done` closes it as lesson 1's Got it
 * does, `search` opens search, `filters` search with its filters panel, `settings` the Settings
 * page `at` through lessonSettingsRequest (an Advanced-only page in Advanced for that visit).
 * `readOnly`: a preview, whose buttons do nothing.
 */
export function ExplainerTip({ tip, onOpenSettings, onDone, readOnly = false }) {
  const t = useT();
  const act = (action) => {
    if (readOnly) return;
    if (action.kind === 'done') onDone?.();
    else if (action.kind === 'search') openSearch();
    else if (action.kind === 'filters') openSearch({ filters: true });
    else if (action.kind === 'settings') onOpenSettings?.(lessonSettingsRequest(action.at, useSettingsStore.getState().settingsAdvanced));
  };
  return (
    <div data-testid="tip-explainer" className="text-sm text-mail-text leading-relaxed">
      {tip.whatKey && <p data-testid="tip-what" className="mb-3">{t(tip.whatKey)}</p>}
      <LessonPoints tip={tip} />
      {tip.extraKey && <p data-testid="tip-extra" className="mb-3 text-[13px] text-mail-text-muted">{t(tip.extraKey)}</p>}
      {tip.actions && (
        <div className="flex flex-wrap gap-2">
          {tip.actions.map((action, i) => (
            <Button key={action.labelKey} data-testid="tip-action" data-kind={action.kind} size="md"
              variant={i === 0 && tip.actions.length > 1 ? 'primary' : 'secondary'} onClick={() => act(action)}>
              {t(action.labelKey)}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
