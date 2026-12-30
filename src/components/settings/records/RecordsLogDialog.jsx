import React, { useEffect, useState } from 'react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { recordsLog, saveTextAs } from '../../../services/records';
import { decodeImapUtf7 } from '../../../utils/imapUtf7';
import { formatDateTime } from '../../../utils/dateFormat';
import { formatCount } from '../../../utils/formatCount';
import { tErr, useT } from '../../../i18n/index.js';
import { useCall } from './RecordsDialogs';

const PAGE = 200;
/** The filter's choices, and the log's events in each. */
export const EVENT_GROUPS = {
  mail: ['saved', 'found', 'repaired', 'encrypted'],
  moves: ['moved', 'renamed'],
  deletions: ['deleted', 'refused'],
  runs: ['run_started', 'run_ended', 'failed'],
  checks: ['checked', 'stamped', 'exported'],
  rules: ['opened', 'sealed', 'period', 'hold', 'keeping', 'complete', 'stamping', 'password'],
};

/** What a line says besides its event, in one line of text. */
export function logDetail(row, say) {
  const place = (folder, uid) => [decodeImapUtf7(folder), uid].filter(Boolean).join(' · ');
  const mails = n => say('common.emailCount', { count: n, n: formatCount(n) });
  switch (row.event) {
    case 'moved': return `${place(row.folder)} → ${place(row.to)}`;
    case 'renamed': return `${place(row.folder, row.uid)} → ${place(row.to, row.to_uid)}`;
    case 'run_ended': return [mails(row.saved), row.failed ? say('records.log.failedCount', { count: row.failed, n: formatCount(row.failed) }) : ''].filter(Boolean).join(' · ');
    case 'failed': return [place(row.folder, row.uid), tErr(row.why)].filter(Boolean).join(' · ');
    case 'period': return `${row.folder ? place(row.folder) : say('records.log.account')} · ${row.years == null && row.folder ? say('records.log.asAccount') : say('records.yearsCount', { count: row.years || 0 })}`;
    case 'hold': return [say(row.on ? 'tips.t14.on' : 'tips.t14.off'), row.reason].filter(Boolean).join(' · ');
    case 'keeping': case 'stamping': return say(row.on ? 'tips.t14.on' : 'tips.t14.off');
    case 'checked': return say(row.log_ok && !row.changed && !row.missing && !row.unknown ? 'records.log.checkGood' : 'records.log.checkBad');
    case 'exported': return mails(row.mails);
    case 'stamped': return say('records.report.line', { line: row.line });
    default: return row.folder ? place(row.folder, row.uid) : '';
  }
}

export function RecordsLogDialog({ account, onClose }) {
  const t = useT();
  const [group, setGroup] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [log, setLog] = useState({ rows: [], total: 0 });
  const [run, busy, error] = useCall();
  const filter = { events: EVENT_GROUPS[group] || [], from: from || null, to: to || null };
  const load = offset => run(async () => {
    const page = await recordsLog(account, { filter, offset, limit: PAGE });
    setLog(now => ({ total: page.total, rows: offset ? [...now.rows, ...page.rows] : page.rows }));
  });
  useEffect(() => { load(0); }, [group, from, to]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = () => run(async () => {
    const { table } = await recordsLog(account, { filter, table: true });
    await saveTextAs(`mailvault-records-log-${new Date().toISOString().slice(0, 10)}.csv`, table, { name: 'CSV', extensions: ['csv'] });
  });
  return (
    <Dialog open portal size="xl" onClose={onClose} title={t('records.log.title')} description={t('records.log.text')}
      footer={<div className="flex w-full justify-end gap-2">
        <Button onClick={save} disabled={busy || !log.total} data-testid="records-log-save">{t('records.log.save')}</Button>
      </div>}>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label={t('records.log.filter')} value={group} onChange={e => setGroup(e.target.value)} data-testid="records-log-filter" className="settings-input !w-auto">
          <option value="">{t('records.log.all')}</option>
          {Object.keys(EVENT_GROUPS).map(key => <option key={key} value={key}>{t(`records.log.group.${key}`)}</option>)}
        </select>
        <input type="date" aria-label={t('common.rangeFrom')} value={from} onChange={e => setFrom(e.target.value)} className="settings-input !w-auto" />
        <input type="date" aria-label={t('common.rangeTo')} value={to} onChange={e => setTo(e.target.value)} className="settings-input !w-auto" />
      </div>
      <div className="max-h-96 overflow-y-auto rounded-lg border border-mail-border" data-testid="records-log-rows">
        {!log.rows.length && !busy && <p className="p-3 text-xs text-mail-text-muted">{t('records.log.none')}</p>}
        {log.rows.map(row => (
          <div key={row.n} className="flex flex-wrap gap-x-3 gap-y-0.5 border-b border-mail-border p-2 text-xs last:border-b-0">
            <span className="w-12 tabular-nums text-mail-text-muted">{row.n}</span>
            <span className="w-44 text-mail-text-muted">{formatDateTime(row.at)}</span>
            <span className="font-medium text-mail-text">{t(`records.log.event.${row.event}`)}</span>
            <span className="min-w-0 break-words text-mail-text">{logDetail(row, t)}</span>
          </div>
        ))}
        {log.rows.length < log.total && <Button variant="ghost" size="sm" fullWidth disabled={busy} onClick={() => load(log.rows.length)}>{t('records.more')}</Button>}
      </div>
      {error && <p role="alert" className="text-xs text-mail-danger">{tErr(error)}</p>}
    </Dialog>
  );
}
