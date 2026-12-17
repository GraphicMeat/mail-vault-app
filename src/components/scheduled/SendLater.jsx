import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useSettingsStore } from '../../stores/settingsStore';
import { intlLocale, hour12For } from '../../utils/dateFormat';
import { formatWallClock, wallClockAt, zoneCity } from '../../utils/scheduledTime';
import { clampDelay } from '../../utils/sendPlan';
import { Spin } from '../ui/SpinField';

const CHIPS = [5, 30, 60, 180];
const WHEN = { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' };

// A clock that stops while the panel is open lies about "at 14:35".
function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** "2 hr 30 min" in the UI locale, with no catalog keys: Intl knows the units. */
export function formatDelay(minutes, locale = intlLocale()) {
  const unit = (unit, n) => new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' }).format(n);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h && unit('hour', h), (m || !h) && unit('minute', m)].filter(Boolean).join(' ');
}

/** The one line that says when an armed plan goes: under Send and in the panel. */
function usePlanText(plan, draft) {
  const t = useT();
  const hour12 = hour12For(useSettingsStore(s => s.timeFormat));
  const now = useNow();
  const locale = intlLocale();
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (plan?.kind === 'in' && plan.minutes > 0) {
    const time = formatWallClock(wallClockAt(now + plan.minutes * 60_000, here), locale,
      { ...(plan.minutes >= 12 * 60 ? WHEN : { hour: 'numeric', minute: '2-digit' }), hour12 });
    return t('compose.later.sendsIn', { duration: formatDelay(plan.minutes, locale), time });
  }
  if (plan?.kind === 'at' && draft?.localTime) {
    return t('compose.later.sendsAt', { time: formatWallClock(draft.localTime, locale, { ...WHEN, hour12 }), city: zoneCity(draft.tz) });
  }
  return '';
}

/**
 * "Send in" hours and minutes, never past `max` minutes (24h 0m, or the free
 * undo window). Hours step by an hour, minutes by a minute across the hour.
 */
export function DelayPicker({ minutes, onChange, max, testIdPrefix = 'compose-later' }) {
  const t = useT();
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const set = (hours, mins) => onChange(clampDelay(hours, mins, max));
  const text = usePlanText({ kind: 'in', minutes });
  const chipClass = (on) => `px-2 py-1 text-xs rounded transition-colors ${on
    ? 'bg-mail-accent-fill text-white' : 'bg-mail-surface-hover hover:bg-mail-border text-mail-text'}`;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 text-sm text-mail-text-muted">
        <Spin value={h} label={t('compose.later.hours')} testId={`${testIdPrefix}-hours`}
          onType={(n) => set(Math.min(n, 24), m)} onStep={(d) => set(0, minutes + d * 60)} />
        <span aria-hidden="true">{t('compose.later.h')}</span>
        <Spin value={m} label={t('compose.later.minutes')} testId={`${testIdPrefix}-minutes`}
          onType={(n) => set(h, Math.min(n, 59))} onStep={(d) => set(0, minutes + d)} />
        <span aria-hidden="true">{t('compose.later.min')}</span>
      </div>
      <div className="review-segments flex flex-wrap items-center gap-2">
        {CHIPS.filter(c => c <= max).map(c => (
          <button key={c} type="button" data-testid={`${testIdPrefix}-chip-${c}`} aria-pressed={c === minutes}
            onClick={() => onChange(c)} className={chipClass(c === minutes)}>
            {formatDelay(c)}
          </button>
        ))}
      </div>
      <p data-testid={`${testIdPrefix}-preview`} className="text-xs text-mail-text-muted min-h-4">{text}</p>
    </div>
  );
}

/**
 * In Compose's footer row once a plan is armed: when it goes, and the way
 * back to Send now. One truncated line with a zero flex basis, so it never
 * grows the footer or wraps the buttons. Not a div: the footer's CSS styles
 * its div children as the button groups.
 */
export function SendPlanNote({ plan, draft, onClear }) {
  const t = useT();
  const text = usePlanText(plan, draft);
  if (!text) return null;
  return (
    <span className="grow basis-0 min-w-0 flex items-center justify-end gap-1 text-xs text-mail-text-muted">
      <span data-testid="compose-send-plan" title={text} className="truncate">{text}</span>
      <button type="button" data-testid="compose-send-plan-clear" aria-label={t('compose.later.clear')}
        title={t('compose.later.clear')} onClick={onClear}
        className="shrink-0 p-0.5 rounded hover:text-mail-text hover:bg-mail-surface-hover">
        <X size={12} />
      </button>
    </span>
  );
}
