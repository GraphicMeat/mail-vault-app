import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { SettingRow } from '../../ui/SettingRow';
import { ToggleSwitch } from '../../ui/ToggleSwitch';
import {
  appVersion, cancelRecordsJob, changeRecords, getRecords, recordsReportText, recordsVerdict,
  runRecordsJob, saveTextAs, setRecordsJob, useRecordsJobs,
} from '../../../services/records';
import { decodeImapUtf7 } from '../../../utils/imapUtf7';
import { formatDateTime } from '../../../utils/dateFormat';
import { formatCount } from '../../../utils/formatCount';
import { tErr, useT } from '../../../i18n/index.js';
import { ChangePasswordDialog, ExpiredDialog, RecoveryCodeDialog, useCall } from './RecordsDialogs';
import { RecordsLogDialog } from './RecordsLogDialog';
import { RecordsExportDialog } from './RecordsExportDialog';

/** Years, saved when the field is left or Enter is pressed. */
function Years({ value, onSave, label, testId, ...rest }) {
  const [typed, setTyped] = useState(value ?? '');
  useEffect(() => setTyped(value ?? ''), [value]);
  const save = () => {
    const years = typed === '' ? null : Math.min(100, Math.max(0, Math.round(Number(typed)) || 0));
    if (years !== (value ?? null)) onSave(years);
  };
  return <input {...rest} type="number" min="0" max="100" inputMode="numeric" aria-label={label} data-testid={testId} value={typed}
    onChange={e => setTyped(e.target.value)} onBlur={save} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} className="settings-input" />;
}

/**
 * The records archive of an account in its backup card (`mailvault_core::records`). `canStart`: the
 * account is in archive mode and Premium. An archive that exists keeps its screen without either:
 * the lock holds and the proof can always be made. `refresh` changes when a backup finished.
 */
export default function RecordsArchive({ account, canStart, refresh }) {
  const t = useT();
  const [view, setView] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [reason, setReason] = useState('');
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const [folder, setFolder] = useState('');
  const [note, setNote] = useState(null);
  const [call, busy, callError] = useCall();
  const [save, , saveError] = useCall();
  const error = callError || saveError;
  // A period saves when its field is left, so by the very click on a button: that button stays on and waits for it.
  const saving = useRef(Promise.resolve());
  const run = work => call(async () => { await saving.current; return work(); });
  const savePeriod = (folder, years) => {
    saving.current = saving.current.then(() => save(async () => setView(await changeRecords(account, { do: 'period', folder, years }))));
  };
  const running = useRecordsJobs(s => s[account.id]);
  const job = running || view?.job;

  const load = useCallback(() => getRecords(account).then(setView, e => console.warn('[records] state not read:', e)), [account.id, account.email]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load, refresh, canStart]);
  // Also a job another window, or this card before it was closed, started.
  useEffect(() => {
    let off = false;
    let stop;
    import('@tauri-apps/api/event').then(({ listen }) => listen('records-progress', ({ payload }) => {
      if (payload?.accountId !== account.id) return;
      setRecordsJob(account.id, payload.finished ? null : payload);
      if (payload.finished) load();
    })).then(un => { if (off) un(); else stop = un; });
    return () => { off = true; stop?.(); };
  }, [account.id, load]);

  if (!view || !(view.on || (canStart && view.available))) return null;

  const change = what => run(async () => setView(await changeRecords(account, what)));
  const doJob = work => run(async () => {
    setNote(null);
    try {
      return await runRecordsJob(account, work);
    } finally {
      load();
    }
  });
  // The dialog shows a failure of its own change; what follows is the card's.
  const withCode = (what, then) => async (newCode, password) => {
    setView(await changeRecords(account, what(newCode, password)));
    setDialog(null);
    if (then) doJob(then);
  };
  const off = busy || !!job;
  const progress = job && (
    <div role="status" data-testid="records-job" className="flex flex-wrap items-center gap-2 text-xs text-mail-text-muted">
      <span>{t(`records.job.${job.kind}`)}{job.total > 0 && ` ${formatCount(job.done)} / ${formatCount(job.total)}`}</span>
      <Button variant="link" size="xs" onClick={() => cancelRecordsJob(job.jobId)}>{t('records.stop')}</Button>
    </div>
  );
  const saveReport = () => run(async () => {
    const text = recordsReportText({ account, report: view.report, version: await appVersion() });
    if (await saveTextAs(`mailvault-records-check-${view.report.at.slice(0, 10)}.txt`, text)) setNote('settings.backup.report.saved');
  });
  const box = children => <div className="space-y-2 rounded-lg border border-mail-border p-3">{children}</div>;
  const ready = view.on && !view.locked && !view.error;
  const exceptions = Object.entries(view.folderYears || {}).sort();
  const free = (view.folders || []).filter(f => !(f in (view.folderYears || {})));

  return (
    <div data-testid="records-archive" className="space-y-3 pt-3 border-t border-mail-border">
      <div>
        <div className="text-sm font-semibold text-mail-text">{t('records.title')}</div>
        <div className="text-xs text-mail-text-muted">{view.on && view.mails != null ? t('records.state', { count: view.mails, n: formatCount(view.mails), lines: formatCount(view.lines) }) : t('records.intro')}</div>
      </div>

      <SettingRow label={t('records.keep')} description={t(view.on && !view.keeping && ready ? 'records.keepOffHint' : 'records.keepHint')}>
        <ToggleSwitch label={t('records.keep')} active={!!(view.on && (view.keeping || !ready))} disabled={off || (view.on && !ready) || (!view.keeping && !canStart)} testId="records-keep"
          onClick={() => (view.on ? change({ do: 'keep', on: !view.keeping }).then(ok => ok && !view.keeping && doJob({ kind: 'settle' })) : setDialog('enable'))} />
      </SettingRow>
      {view.error && <p role="alert" className="text-xs text-mail-danger">{tErr(view.error)}</p>}

      {view.on && !view.error && (view.locked || (view.password && !view.open)) && box(<>
        <SettingRow label={t('records.unlock')} description={t(view.locked ? 'records.lockedHint' : 'records.unlockHint')}>
          <input type="password" value={secret} autoComplete="off" onChange={e => setSecret(e.target.value)} data-testid="records-secret" className="settings-input" />
        </SettingRow>
        <Button size="sm" disabled={off || !secret} data-testid="records-unlock" onClick={async () => { if (await change({ do: 'unlock', secret })) setSecret(''); }}>{t('records.unlockDo')}</Button>
      </>)}

      {ready && <>
        {!job && (view.plainLeft > 0 || (view.keeping && !view.settled)) && box(<>
          <p className="text-xs text-mail-warning">{view.plainLeft > 0 ? t('records.plainLeft', { count: view.plainLeft, n: formatCount(view.plainLeft) }) : t('records.unsettled')}</p>
          <Button size="sm" disabled={off} onClick={() => doJob({ kind: 'settle' })}>{t('common.continue')}</Button>
        </>)}

        <SettingRow label={t('records.years')} description={t('records.yearsHint')}>
          <Years value={view.years || null} label={t('records.years')} testId="records-years" disabled={off} onSave={years => savePeriod(null, years)} />
        </SettingRow>
        {exceptions.map(([name, years]) => (
          <SettingRow key={name} label={decodeImapUtf7(name)}>
            <Years value={years} label={decodeImapUtf7(name)} disabled={off} onSave={next => savePeriod(name, next)} />
          </SettingRow>
        ))}
        {free.length > 0 && <SettingRow label={t('records.folderYears')} description={t('records.folderYearsHint')}>
          <div className="flex gap-2">
            <select aria-label={t('records.folderYears')} value={folder} onChange={e => setFolder(e.target.value)} className="settings-input">
              <option value="">{t('records.chooseFolder')}</option>
              {free.map(f => <option key={f} value={f}>{decodeImapUtf7(f)}</option>)}
            </select>
            <Button size="sm" disabled={off || !folder} onClick={() => change({ do: 'period', folder, years: view.years || 0 }).then(() => setFolder(''))}>{t('contacts.review.add')}</Button>
          </div>
        </SettingRow>}

        <SettingRow label={t('records.hold')} description={view.hold != null ? t('records.holdOn', { reason: view.hold }) : t('records.holdHint')}>
          <ToggleSwitch label={t('records.hold')} active={view.hold != null} disabled={off} testId="records-hold"
            onClick={() => (view.hold != null ? change({ do: 'hold', on: false }) : setDialog(dialog === 'hold' ? null : 'hold'))} />
        </SettingRow>
        {dialog === 'hold' && box(<>
          <SettingRow label={t('records.holdReason')}><input value={reason} onChange={e => setReason(e.target.value)} data-testid="records-reason" className="settings-input" /></SettingRow>
          <Button size="sm" disabled={off || !reason.trim()} data-testid="records-hold-do"
            onClick={async () => { if (await change({ do: 'hold', on: true, reason })) { setDialog(null); setReason(''); } }}>{t('records.holdDo')}</Button>
        </>)}
        {view.expired > 0 && box(<>
          <p className="text-xs text-mail-text">{t('records.expired', { count: view.expired, n: formatCount(view.expired) })}</p>
          <Button size="sm" disabled={off} data-testid="records-expired" onClick={() => setDialog('expired')}>{t('records.expiredShow')}</Button>
        </>)}

        <SettingRow label={t('records.stamping')} description={`${t('records.stampingHint')}${view.stampedAt ? ` ${t('records.stampedAt', { time: formatDateTime(view.stampedAt) })}` : ''}`}>
          <ToggleSwitch label={t('records.stamping')} active={!!view.stamping} disabled={off} testId="records-stamping" onClick={() => change({ do: 'stamping', on: !view.stamping })} />
        </SettingRow>

        <SettingRow label={t('records.password')} description={t(view.password ? 'records.passwordOnHint' : 'records.passwordHint')}>
          <div className="flex flex-wrap gap-2">
            {!view.password && <Button size="sm" disabled={off} data-testid="records-password" onClick={() => setDialog('password')}>{t('records.passwordDo')}</Button>}
            {view.password && <Button size="sm" disabled={off} onClick={() => setDialog('change')}>{t('records.changePassword')}</Button>}
            {view.password && view.open && <Button size="sm" disabled={off} onClick={() => change({ do: 'lock' })}>{t('records.lock')}</Button>}
          </div>
        </SettingRow>
        <SettingRow label={t('records.code')} description={t('records.codeHint')}>
          <Button size="sm" disabled={off} onClick={() => setDialog('code')}>{t('records.codeTitle')}</Button>
        </SettingRow>

        {box(<>
          <SettingRow label={t('records.check')} description={t('records.checkHint')}>
            <input value={code} onChange={e => setCode(e.target.value)} placeholder={t('records.checkCode')} autoComplete="off" spellCheck={false} className="settings-input" />
          </SettingRow>
          {view.report && <p data-testid="records-verdict" className={`text-xs ${view.report.good ? 'text-mail-success' : 'text-mail-danger'}`}>
            {t('records.checkedAt', { time: formatDateTime(view.report.at) })} {recordsVerdict(view.report)}
          </p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="accentTint" size="sm" disabled={off} data-testid="records-check" onClick={async () => { if (await doJob({ kind: 'check', code: code.trim() || null })) setCode(''); }}>{t('records.check')}</Button>
            {view.report && <Button size="sm" disabled={off} data-testid="records-report" onClick={saveReport}>{t('settings.backup.report.save')}</Button>}
            {note && <span role="status" className="text-xs text-mail-text-muted">{t(note)}</span>}
          </div>
        </>)}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" data-testid="records-log" onClick={() => setDialog('log')}>{t('records.log.show')}</Button>
          <Button size="sm" disabled={off || (view.password && !view.open)} data-testid="records-export-open" onClick={() => setDialog('export')}>{t('records.export.open')}</Button>
        </div>
        <p className="text-xs text-mail-text-muted">{t('records.limits')}</p>
      </>}
      {progress}
      {error && <p role="alert" className="text-xs text-mail-danger">{tErr(error)}</p>}

      {dialog === 'enable' && <RecoveryCodeDialog kind="enable" onClose={() => setDialog(null)} onDone={withCode(c => ({ do: 'enable', code: c }), { kind: 'settle' })} />}
      {dialog === 'code' && <RecoveryCodeDialog kind="code" needsSecret={view.password} onClose={() => setDialog(null)} onDone={withCode((c, s) => ({ do: 'code', code: c, secret: s || null }))} />}
      {dialog === 'password' && <RecoveryCodeDialog kind="password" onClose={() => setDialog(null)} onDone={withCode((c, password) => ({ do: 'password', password, code: c }), { kind: 'settle' })} />}
      {dialog === 'change' && <ChangePasswordDialog onClose={() => setDialog(null)} onDone={async (old, password) => { setView(await changeRecords(account, { do: 'changePassword', old, new: password })); setDialog(null); }} />}
      {dialog === 'expired' && <ExpiredDialog account={account} onClose={() => setDialog(null)} />}
      {dialog === 'log' && <RecordsLogDialog account={account} onClose={() => setDialog(null)} />}
      {dialog === 'export' && <RecordsExportDialog account={account} folders={view.folders} report={view.report} progress={progress} onClose={() => setDialog(null)} />}
    </div>
  );
}
