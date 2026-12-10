// Desktop's Snooze picker (src/components/SnoozePicker.jsx) as a phone sheet, from the viewer's
// More: desktop's presets (utils/snoozePresets.js), each with the time it comes to, and a date and
// time of the user's own. A pick snoozes the open message through the engine
// (`mobile.snooze.create`, snooze.rs: into the Snoozed folder, back unread at that time) and calls
// `onDone`; a refusal stays on the sheet. IMAP accounts only (`snoozable`), as on desktop.
import React, { useMemo, useState } from 'react';
import Sheet from './Sheet.jsx';
import { useT } from './i18n.js';
import { daemonCall } from './transport.js';
import { ERROR_KEYS, errorKey } from './errors.js';
import { formatSendTime } from './format.js';
import { haptic } from './haptics.js';
import { snoozePresets } from '../utils/snoozePresets.js';
import { Button } from '../components/ui/Button.jsx';

/** Whether the account's mail can be snoozed: the engine wakes over IMAP only. */
export const snoozable = (account) => Boolean(account) && account.kind !== 'graph' && account.kind !== 'jmap';

const pad = (n) => String(n).padStart(2, '0');
const localInput = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function problemOf(err) {
  if (err?.code === 'INTERNAL' && Object.hasOwn(ERROR_KEYS, err.message)) return errorKey(err.message);
  if (err?.code === 'INVALID') return 'snooze.unavailable';
  return errorKey(err?.code);
}

export default function SnoozeSheet({ accountId, folder, row, onDone, onClose }) {
  const t = useT();
  const now = Date.now();
  const presets = useMemo(() => snoozePresets(now), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [custom, setCustom] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  const customAt = custom ? new Date(custom).getTime() : NaN;

  const snooze = async (wakeAt) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await daemonCall('mobile.snooze.create', { accountId, folder, uids: [row.uid], wakeAt });
      haptic.notify('success');
      onDone?.();
    } catch (err) {
      haptic.notify('error');
      setProblem(problemOf(err));
      setBusy(false);
    }
  };

  return (
    <Sheet kind="sheet" label={t('snooze.title')} onClose={onClose}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title">{t('snooze.title')}</h2>
      <div className="mv-sheet__actions">
        {presets.map((p) => (
          <button key={p.id} type="button" className="mv-sheet__action mv-schedule__choice" data-mv-snooze={p.id} disabled={busy} onClick={() => snooze(p.at)}>
            <span className="mv-schedule__label">{t(`snooze.preset.${p.id}`)}</span>
            <span className="mv-schedule__about">{formatSendTime(p.at, now)}</span>
          </button>
        ))}
      </div>
      <div className="mv-schedule__custom">
        <label className="mv-schedule__pick" htmlFor="mv-snooze-at">{t('snooze.pickTime')}</label>
        <input id="mv-snooze-at" className="mv-schedule__input" type="datetime-local" value={custom} min={localInput(now)}
          onChange={(e) => { setCustom(e.target.value); setProblem(null); }} />
        <Button variant="secondary" size="touch" className="self-end" disabled={!Number.isFinite(customAt) || customAt <= Date.now() || busy} onClick={() => snooze(customAt)}>
          {t('snooze.confirm')}
        </Button>
      </div>
      {problem && <p className="mv-compose__error" role="alert">{t(problem)}</p>}
      <div className="mv-sheet__actions">
        <button type="button" className="mv-sheet__action" onClick={onClose}>{t('common.cancel')}</button>
      </div>
    </Sheet>
  );
}
