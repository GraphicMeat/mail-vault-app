import React, { useState } from 'react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { SettingRow } from '../../ui/SettingRow';
import { appVersion, recordsReportText, runRecordsJob } from '../../../services/records';
import { pickFolder, showSavedFolder } from '../../../services/attachmentExport';
import { decodeImapUtf7 } from '../../../utils/imapUtf7';
import { formatCount } from '../../../utils/formatCount';
import { tErr, useT } from '../../../i18n/index.js';
import { TickList, useCall } from './RecordsDialogs';

/** Chosen mail as one ZIP for an auditor: found first, listed, unticked where not wanted, then written. */
export function RecordsExportDialog({ account, folders, report, progress, onClose }) {
  const t = useT();
  const [filter, setFilter] = useState({ from: '', to: '', words: '', folders: [] });
  const [rows, setRows] = useState(null);
  const [ticked, setTicked] = useState(() => new Set());
  const [saved, setSaved] = useState(null);
  const [run, busy, error] = useCall();
  const set = patch => { setFilter({ ...filter, ...patch }); setRows(null); setSaved(null); };
  const asked = { ...filter, from: filter.from || null, to: filter.to || null };

  const find = () => run(async () => {
    setSaved(null);
    const found = (await runRecordsJob(account, { kind: 'list', filter: asked })).rows;
    setRows(found);
    setTicked(new Set(found.map(r => r.line)));
  });
  const write = () => run(async () => {
    const folder = await pickFolder(t('records.export.folder'));
    if (!folder) return;
    const last = report || await runRecordsJob(account, { kind: 'check', code: null });
    const { join } = await import('@tauri-apps/api/path');
    const dest = await join(folder, `mailvault-records-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.zip`);
    const text = recordsReportText({ account, report: last, version: await appVersion() });
    await runRecordsJob(account, { kind: 'export', filter: asked, lines: [...ticked], report: text, dest }, folder);
    setSaved(dest);
  });

  return (
    <Dialog open portal size="xl" onClose={onClose} dismissable={!busy} title={t('records.export.title')} description={t('records.export.text')}
      footer={<div className="flex w-full flex-wrap items-center justify-end gap-2">
        {progress}
        <Button onClick={find} disabled={busy} data-testid="records-find">{t('records.export.find')}</Button>
        <Button variant="primary" onClick={write} disabled={busy || !ticked.size || !rows} loading={busy} data-testid="records-export">
          {t('records.export.do', { count: rows ? ticked.size : 0, n: formatCount(rows ? ticked.size : 0) })}
        </Button>
      </div>}>
      <SettingRow label={t('common.rangeFrom')}><input type="date" value={filter.from} onChange={e => set({ from: e.target.value })} className="settings-input" /></SettingRow>
      <SettingRow label={t('common.rangeTo')}><input type="date" value={filter.to} onChange={e => set({ to: e.target.value })} className="settings-input" /></SettingRow>
      <SettingRow label={t('records.export.words')} description={t('records.export.wordsHint')}>
        <input value={filter.words} onChange={e => set({ words: e.target.value })} className="settings-input" data-testid="records-words" />
      </SettingRow>
      {folders.length > 1 && <fieldset className="space-y-1">
        <legend className="text-sm font-medium text-mail-text">{t('records.export.folders')}</legend>
        <p className="text-xs text-mail-text-muted">{t('records.export.foldersHint')}</p>
        <div className="flex max-h-32 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
          {folders.map(folder => (
            <label key={folder} className="flex items-center gap-1.5 text-xs text-mail-text">
              <input type="checkbox" checked={filter.folders.includes(folder)}
                onChange={() => set({ folders: filter.folders.includes(folder) ? filter.folders.filter(f => f !== folder) : [...filter.folders, folder] })} />
              {decodeImapUtf7(folder)}
            </label>
          ))}
        </div>
      </fieldset>}
      {rows && !rows.length && <p className="text-xs text-mail-text-muted">{t('records.export.none')}</p>}
      {rows?.length > 0 && <TickList rows={rows} ticked={ticked} onTicked={setTicked}
        describe={r => [r.date, r.from, r.subject, decodeImapUtf7(r.folder)].filter(Boolean).join(' · ')} />}
      {saved && <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-mail-success">
        <span className="break-all">{t('records.export.saved', { path: saved })}</span>
        <Button variant="link" size="xs" onClick={() => showSavedFolder(saved)}>{t('records.export.show')}</Button>
      </div>}
      {error && <p role="alert" className="text-xs text-mail-danger">{tErr(error)}</p>}
    </Dialog>
  );
}
