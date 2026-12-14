import React, { useEffect, useState } from 'react';
import { AnimatePresence } from 'framer-motion';
import { Download, X } from 'lucide-react';
import { ToastShell } from './ui/ToastShell';
import { Button } from './ui/Button';
import { useT } from '../i18n/index.js';
import { formatCount } from '../utils/formatCount';
import * as mailImport from '../services/mailImport';

const without = (obj, id) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== id));

// The face a job shows, read off the daemon's payload.
function face(p) {
  if (p.active) return 'running';
  if (p.error) return 'failed';
  return p.cancelled ? 'cancelled' : 'done';
}

const TITLE = {
  running: 'mailImport.chip.title',
  done: 'mailImport.chip.titleDone',
  cancelled: 'mailImport.chip.titleCancelled',
  failed: 'mailImport.chip.titleFailed',
};

/**
 * A run's last event. The folders mode made new local folders: the sidebar
 * lists them again, and a run started while this window was open (`ours`)
 * opens its new root, as the MBOX "separate folder" import does. Into existing
 * folders, the folder on screen of that account lists again so the new mail
 * shows.
 */
async function afterRun(p, ours) {
  const { useMailStore } = await import('../stores/mailStore');
  const s = useMailStore.getState();
  const root = p.result?.rootFolder?.name;
  if (root) {
    if (ours) { await s.activateAccount(p.accountId, root); return; }
    const { loadLocalFolders } = await import('../services/workflows/folderOps');
    await loadLocalFolders(p.accountId);
    return;
  }
  if (p.result?.imported > 0 && s.activeAccountId === p.accountId) await s.activateAccount(p.accountId, s.activeMailbox);
}

/**
 * Progress of an Outlook or Thunderbird import: a corner chip, like the MBOX
 * upload's, that never blocks or steals focus. The daemon throttles its events
 * to two a second, so each one renders. One row per job (one job per
 * account). Asks the daemon on start and when it comes back for a job already
 * running; one that ended before is not shown again.
 */
export function MailImportProgress() {
  const [jobs, setJobs] = useState({});
  const [refused, setRefused] = useState({}); // jobId -> catalog key of a refused Cancel

  useEffect(() => {
    let alive = true;
    const unlisteners = [];
    // Jobs the daemon already had when this window asked: a quit or another
    // window's session started them, so their end never moves the view. Any
    // other job was started while this window was open (by the dialog, which
    // may live in the Settings window, whose memory this one cannot see).
    const found = new Set();
    const keep = (p) => p.then((un) => { if (alive) unlisteners.push(un); else un?.(); });

    keep(mailImport.onProgress((p) => {
      if (!alive || !p?.jobId) return;
      if (p.active) mailImport.runningAccounts.add(p.accountId); else mailImport.runningAccounts.delete(p.accountId);
      setJobs((cur) => ({ ...cur, [p.jobId]: p }));
      if (!p.active) afterRun(p, !found.has(p.jobId)).catch((e) => console.warn('[mailImport] reload after the import failed:', e));
    }));

    // `restarted`: the daemon came back and its list replaces the running
    // rows; a summary already on screen stays until dismissed.
    const load = (restarted) => {
      mailImport.status().then((list) => {
        if (!alive) return;
        for (const p of list) found.add(p.jobId);
        mailImport.runningAccounts.clear();
        for (const p of list) if (p.active) mailImport.runningAccounts.add(p.accountId);
        const live = Object.fromEntries(list.filter((p) => p.active).map((p) => [p.jobId, p]));
        setJobs((cur) => (restarted
          ? { ...Object.fromEntries(Object.entries(cur).filter(([, p]) => !p.active)), ...live }
          : { ...live, ...cur }));
      }, (e) => console.warn('[mailImport] could not list the imports:', e?.message || e));
    };
    keep(mailImport.onDaemonReconnected(() => load(true)));
    load(false);

    return () => { alive = false; unlisteners.forEach((un) => un?.()); };
  }, []);

  const dismiss = (jobId) => {
    setJobs((cur) => without(cur, jobId));
    setRefused((cur) => without(cur, jobId));
  };
  // The row moves on the daemon's last event, not on the answer.
  const cancel = (jobId) => mailImport.cancel(jobId).then(
    () => setRefused((cur) => without(cur, jobId)),
    (e) => {
      if (mailImport.errorKey(e) === 'errors.E_MAIL_IMPORT_NOT_FOUND') return;
      console.warn('[mailImport] cancel refused:', e?.message || e);
      setRefused((cur) => ({ ...cur, [jobId]: mailImport.errorKey(e) }));
    },
  );

  const list = Object.values(jobs);
  return (
    <AnimatePresence>
      {list.length > 0 && (
        <ToastShell position="bottom-left" role="presentation" bare data-testid="mail-import-chip"
          className="w-80 flex flex-col gap-2">
          {list.map((job) => <ImportRow key={job.jobId} job={job} refused={refused[job.jobId]} onCancel={cancel} onDismiss={dismiss} />)}
        </ToastShell>
      )}
    </AnimatePresence>
  );
}

function ImportRow({ job, refused, onCancel, onDismiss }) {
  const t = useT();
  const f = face(job);
  const title = t(TITLE[f]);
  const result = job.result;
  const counts = result
    ? { imported: result.imported, skipped: result.skipped, failed: result.failed }
    : { imported: Math.max(0, (job.completed || 0) - (job.skippedCount || 0) - (job.failedCount || 0)), skipped: job.skippedCount, failed: job.failedCount };
  const nonMail = result ? result.skippedNonMail : job.skippedNonMail;
  // By messages when the scan counted them, else by folders.
  const percent = typeof job.total === 'number' && job.total > 0
    ? Math.min(100, Math.floor(((job.completed || 0) * 100) / job.total))
    : job.foldersTotal > 0 ? Math.min(100, Math.floor(((job.foldersDone || 0) * 100) / job.foldersTotal)) : 0;

  return (
    <div data-testid="mail-import-job" data-job-id={job.jobId} data-state={f}
      className="bg-mail-surface border border-mail-border rounded-xl px-3 py-2.5 text-sm">
      <div className="flex items-start gap-2">
        <Download size={14} className="text-mail-accent-text flex-shrink-0 mt-0.5" />
        {/* Only this line is announced, and it changes only with the state. */}
        <p role="status" aria-live="polite" className="flex-1 min-w-0 font-medium text-mail-text break-words">{title}</p>
        {f !== 'running' && (
          <Button variant="ghost" icon size="xs" aria-label={t('common.close')} data-testid="mail-import-dismiss" onClick={() => onDismiss(job.jobId)}>
            <X size={14} className="text-mail-text-muted" />
          </Button>
        )}
      </div>
      {f === 'running' && job.currentFolder && (
        <p className="mt-1 text-xs text-mail-text-muted truncate" title={job.currentFolder}>
          {t('mailImport.chip.folder', { done: formatCount(Math.min((job.foldersDone || 0) + 1, job.foldersTotal || 1)), total: formatCount(job.foldersTotal || 0), name: job.currentFolder })}
        </p>
      )}
      <p className="mt-1 text-xs text-mail-text-muted">
        {t('mailImport.chip.counts', { imported: formatCount(counts.imported || 0), skipped: formatCount(counts.skipped || 0), failed: formatCount(counts.failed || 0) })}
      </p>
      {nonMail > 0 && <p className="mt-1 text-xs text-mail-text-muted">{t('mailImport.chip.nonMail', { n: formatCount(nonMail) })}</p>}
      {result?.partial > 0 && <p className="mt-1 text-xs text-mail-text-muted">{t('mailImport.chip.partial', { n: formatCount(result.partial) })}</p>}
      {f === 'running' && (
        <div role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label={title}
          className="mt-2 h-1.5 rounded-full bg-mail-border overflow-hidden">
          <div className="h-1.5 rounded-full bg-mail-accent transition-all" style={{ width: `${percent}%` }} />
        </div>
      )}
      {job.error && <p className="mt-1 text-xs text-mail-danger">{t(mailImport.errorKey(job.error))}</p>}
      {refused && <p className="mt-1 text-xs text-mail-danger">{t(refused)}</p>}
      {f === 'running' && (
        <div className="mt-2 flex items-center gap-2">
          <Button variant="ghost" size="xs" data-testid="mail-import-cancel" onClick={() => onCancel(job.jobId)}>{t('common.cancel')}</Button>
        </div>
      )}
    </div>
  );
}
