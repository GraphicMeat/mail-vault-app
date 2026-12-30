import React, { useEffect, useState } from 'react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { SettingRow } from '../../ui/SettingRow';
import { expiredRecords, newRecoveryCode, runRecordsJob } from '../../../services/records';
import { decodeImapUtf7 } from '../../../utils/imapUtf7';
import { formatCount } from '../../../utils/formatCount';
import { tErr, useT } from '../../../i18n/index.js';

const lastGroup = code => code.split('-').pop();
const Field = props => <input {...props} autoComplete="off" autoCapitalize="none" spellCheck={false} className="settings-input" />;
const Problem = ({ error }) => (error ? <p role="alert" className="text-xs text-mail-danger">{tErr(error)}</p> : null);

/** `[run, busy, error]`: one call at a time, its failure in the dialog that made it. */
export function useCall() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const run = async call => {
    setBusy(true);
    setError(null);
    try {
      await call();
      return true;
    } catch (e) {
      console.error('[records] call failed:', e);
      setError(e);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return [run, busy, error];
}

/**
 * Shows a new recovery code once, and goes on when its last group was typed: `onDone(code, typed)`.
 * `kind`: `enable`, `code` (a new one), `password` (asks for the password as well).
 * `needsSecret`: the archive has a password, so a new code needs it.
 */
export function RecoveryCodeDialog({ kind, needsSecret, onDone, onClose }) {
  const t = useT();
  const [code, setCode] = useState('');
  const [typed, setTyped] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [copied, setCopied] = useState(false);
  const [run, busy, error] = useCall();
  useEffect(() => { run(async () => setCode(await newRecoveryCode())); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const right = !!code && typed.trim().toUpperCase() === lastGroup(code);
  const ready = right && (kind !== 'password' || (password.length >= 8 && password === again)) && (!needsSecret || !!password);
  const done = () => run(() => onDone(code, password));
  return (
    <Dialog open portal onClose={onClose} dismissable={!busy} title={t(`records.${kind}Title`)} description={t(`records.${kind}Text`)}
      footer={<div className="flex w-full justify-end gap-2">
        <Button onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
        <Button variant="primary" data-testid="records-code-done" onClick={done} disabled={!ready || busy} loading={busy}>{t(`records.${kind}Do`)}</Button>
      </div>}>
      {kind === 'password' && <>
        <SettingRow label={t('records.newPassword')} description={t('records.passwordRule')}><Field type="password" value={password} onChange={e => setPassword(e.target.value)} /></SettingRow>
        <SettingRow label={t('records.repeatPassword')}><Field type="password" value={again} onChange={e => setAgain(e.target.value)} /></SettingRow>
      </>}
      {needsSecret && <SettingRow label={t('records.secret')}><Field type="password" value={password} onChange={e => setPassword(e.target.value)} /></SettingRow>}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-mail-border p-3">
        <code data-testid="records-code" className="flex-1 select-text break-words text-sm text-mail-text">{code}</code>
        <Button size="sm" disabled={!code} onClick={() => run(async () => { await navigator.clipboard.writeText(code); setCopied(true); })}>
          {t(copied ? 'contacts.action.copied' : 'viewer.copy')}
        </Button>
      </div>
      <p className="text-xs text-mail-text-muted">{t('records.codeKeep')}</p>
      <SettingRow label={t('records.codeType')}><Field value={typed} onChange={e => setTyped(e.target.value)} data-testid="records-code-typed" /></SettingRow>
      <Problem error={error} />
    </Dialog>
  );
}

export function ChangePasswordDialog({ onDone, onClose }) {
  const t = useT();
  const [old, setOld] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [run, busy, error] = useCall();
  return (
    <Dialog open portal onClose={onClose} dismissable={!busy} title={t('records.changePassword')}
      footer={<div className="flex w-full justify-end gap-2">
        <Button onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
        <Button variant="primary" onClick={() => run(() => onDone(old, password))} loading={busy}
          disabled={busy || !old || password.length < 8 || password !== again}>{t('records.changePassword')}</Button>
      </div>}>
      <SettingRow label={t('records.secret')}><Field type="password" value={old} onChange={e => setOld(e.target.value)} /></SettingRow>
      <SettingRow label={t('records.newPassword')} description={t('records.passwordRule')}><Field type="password" value={password} onChange={e => setPassword(e.target.value)} /></SettingRow>
      <SettingRow label={t('records.repeatPassword')}><Field type="password" value={again} onChange={e => setAgain(e.target.value)} /></SettingRow>
      <Problem error={error} />
    </Dialog>
  );
}

const PAGE = 200;

/** Mail with a tick each: `ticked` is a Set of log lines. Long lists come in pages. */
export function TickList({ rows, ticked, onTicked, describe }) {
  const t = useT();
  const [shown, setShown] = useState(PAGE);
  const all = ticked.size === rows.length;
  const flip = line => {
    const next = new Set(ticked);
    if (!next.delete(line)) next.add(line);
    onTicked(next);
  };
  return (
    <div className="space-y-2">
      <Button variant="link" size="xs" onClick={() => onTicked(new Set(all ? [] : rows.map(r => r.line)))}>{t(all ? 'records.tickNone' : 'records.tickAll')}</Button>
      <div className="max-h-72 overflow-y-auto rounded-lg border border-mail-border" data-testid="records-ticks">
        {rows.slice(0, shown).map(row => (
          <label key={row.line} className="flex items-start gap-2 border-b border-mail-border p-2 text-xs last:border-b-0">
            <input type="checkbox" checked={ticked.has(row.line)} onChange={() => flip(row.line)} />
            <span className="min-w-0 break-words text-mail-text">{describe(row)}</span>
          </label>
        ))}
        {rows.length > shown && <Button variant="ghost" size="sm" fullWidth onClick={() => setShown(shown + PAGE)}>{t('records.more')}</Button>}
      </div>
    </div>
  );
}

/** Mail past its period. Nothing is ticked, and nothing goes unless the person ticks it. */
export function ExpiredDialog({ account, onClose }) {
  const t = useT();
  const [rows, setRows] = useState(null);
  const [ticked, setTicked] = useState(() => new Set());
  const [run, busy, error] = useCall();
  useEffect(() => { run(async () => setRows((await expiredRecords(account)).rows)); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const remove = async () => {
    if (await run(() => runRecordsJob(account, { kind: 'delete', lines: [...ticked] }))) onClose();
  };
  return (
    <Dialog open portal size="lg" onClose={onClose} dismissable={!busy} title={t('records.expiredTitle')} description={t('records.expiredText')}
      footer={<div className="flex w-full justify-end gap-2">
        <Button onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
        <Button variant="danger" onClick={remove} disabled={busy || !ticked.size} loading={busy} data-testid="records-delete">
          {t('records.expiredDo', { count: ticked.size, n: formatCount(ticked.size) })}
        </Button>
      </div>}>
      {rows && <TickList rows={rows} ticked={ticked} onTicked={setTicked}
        describe={r => `${new Date(r.date * 1000).toISOString().slice(0, 10)} · ${decodeImapUtf7(r.folder)} · ${t('records.keptUntil', { day: r.until })}`} />}
      <Problem error={error} />
    </Dialog>
  );
}
