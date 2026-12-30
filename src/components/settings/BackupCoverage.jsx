import React, { useState } from 'react';
import { Button } from '../ui/Button';
import { InfoPopover } from '../ui/InfoPopover';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { send } from '../../services/transport';
import { formatCount } from '../../utils/formatCount';
import { formatDateTime } from '../../utils/dateFormat';
import { decodeImapUtf7 } from '../../utils/imapUtf7';
import { tErr, useT } from '../../i18n/index.js';
import { Private } from '../privacy/Private';

/**
 * Where an account's emails are: in the vault, and in the backup folder. The
 * daemon counts (`coverage` on a backup frame and on `backup.schedule.get`);
 * nothing here adds up on its own, and nothing reads "all" before every folder
 * is counted.
 */

/** Emails the backup folder lacks. */
export const lacking = c => (c?.copied == null ? 0 : c.vault - c.copied);

/** Every email of the server is saved, whatever labels are still to follow. */
export function allSaved(coverage) {
  const u = coverage?.unique;
  return !!u && u.emails > 0 && u.vault >= u.emails && (u.copied ?? u.emails) >= u.emails;
}

/** The one thing the card says about the account: its key, tone and counts. */
export function backupVerdict({ live, pending, queued, paused, coverage, lastStatus, lastBackupTime, hasFolder }) {
  const missing = lacking(coverage);
  const left = coverage ? coverage.emails - coverage.vault : 0;
  const unsaved = coverage?.unique ? coverage.unique.emails - coverage.unique.vault : 0;
  const say = (key, tone = 'muted', count) => ({ key, tone, count });
  if (live) return say('now', 'accent');
  if (pending) return say('pending');
  if (queued) return say('waiting');
  if (paused) return say('paused', 'warning');
  if (lastStatus === 'failed') return say('failed', 'danger');
  if (missing > 0) return say('missing', 'warning', missing);
  if (lastStatus === 'degraded') return say('incomplete', 'warning');
  if (!coverage) return say(lastBackupTime ? 'finished' : 'never');
  if (left > 0 && allSaved(coverage)) return say('labels', 'success', left);
  if (left > 0) return say('left', 'warning', unsaved || left);
  if (!coverage.complete) return say('unfinished', 'warning');
  if (coverage.copied != null) return say('safe', 'success');
  return hasFolder ? say('nextFills', 'warning') : say('thisComputer');
}

export function Bar({ done, total, tone = 'accent', testId, thin }) {
  const height = thin ? 'h-1' : 'h-1.5';
  const fill = tone === 'success' ? 'bg-mail-success' : 'bg-mail-accent';
  return (
    <div aria-hidden="true" className={`${height} rounded-full bg-mail-border overflow-hidden`}>
      {total > 0 ? (
        // Never full before the last one is there.
        <div data-testid={testId} className={`${height} rounded-full ${fill} transition-all`}
          style={{ width: `${Math.min(100, Math.floor((done / total) * 100))}%` }} />
      ) : (
        // Nothing to measure yet: show motion, not an empty track.
        <div data-testid={testId} className={`${height} w-1/3 rounded-full ${fill} animate-pulse`} />
      )}
    </div>
  );
}

function Lane({ testId, title, where, done, total, note, tone }) {
  const t = useT();
  return (
    <div data-testid={testId} className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 text-sm font-semibold text-mail-text">
          {title} {where && <span className="text-xs font-normal text-mail-text-muted break-all">{where}</span>}
        </div>
        <div className="text-sm font-semibold text-mail-text tabular-nums">
          {total == null ? t('settings.backup.status.count', { count: done, n: formatCount(done) })
            : t('settings.backup.status.of', { done: formatCount(done), total: formatCount(total) })}
        </div>
      </div>
      {total != null && <Bar done={done} total={total || 1} tone={tone === 'success' ? 'success' : 'accent'} />}
      {note && (
        <div className={`text-xs ${tone === 'success' ? 'text-mail-success' : tone === 'warning' ? 'text-mail-warning' : 'text-mail-text-muted'}`}>{note}</div>
      )}
    </div>
  );
}

/** The two places. `vaultCount` stands in until a run or a check has counted. */
export function BackupLanes({ safe, coverage, vaultCount, live, checking, folderPath, onChooseFolder }) {
  const t = useT();
  const plural = (key, count) => t(`settings.backup.status.${key}`, { count, n: formatCount(count) });
  const inVault = coverage?.unique?.vault ?? coverage?.vault ?? vaultCount;
  if (inVault == null) return null;
  const complete = !!coverage?.complete;
  // Each email once, when the daemon could tell; else added up over the folders.
  const unique = coverage?.unique;
  const emails = unique || coverage;
  const total = complete ? emails.emails : null;
  const left = complete ? emails.emails - emails.vault : 0;
  const missing = lacking(coverage);
  const uncounted = complete ? null
    : checking ? t('settings.backup.status.checking')
    : coverage ? t(`settings.backup.status.${live ? 'counting' : 'partial'}`) : null;
  // Counts can outlive a failed run. Reserve success cues for the account verdict.
  const all = safe && t('settings.backup.status.all');
  return (
    <div className="space-y-4">
      <BackupAbout unique={unique} />
      {/* An archive lives in the backup folder alone. */}
      {!coverage?.archive && <Lane testId="backup-lane-vault" title={t('settings.backup.status.vault')} where={t('settings.backup.status.vaultWhere')}
        done={inVault} total={total}
        note={uncounted || (complete && (left > 0 ? plural('left', left) : all))}
        tone={safe ? 'success' : null} />}
      {coverage?.copied != null ? (
        <Lane testId="backup-lane-folder" title={t('settings.backup.status.folder')} where={folderPath && <Private>{folderPath}</Private>}
          done={emails.copied ?? coverage.copied} total={total}
          note={[left > 0 && plural(coverage.archive ? 'left' : 'follow', left), missing > 0 && plural('lacks', missing)].filter(Boolean).join(' ')
            || uncounted || (complete && all)}
          tone={missing > 0 ? 'warning' : safe ? 'success' : null} />
      ) : (
        <div data-testid="backup-lane-folder" className="flex flex-wrap items-center justify-between gap-2 text-xs text-mail-text-muted">
          <span>{t(folderPath ? 'settings.backup.status.folderNext' : 'settings.backup.status.noFolder')}</span>
          {!folderPath && onChooseFolder && (
            <Button variant="accentTint" size="sm" className="text-xs" onClick={onChooseFolder}>{t('settings.backup.config.chooseFolder')}</Button>
          )}
        </div>
      )}
      <LabelCopies unique={unique} />
    </div>
  );
}

/** The same emails in every folder they are in. Nothing when no email is in two. */
export function LabelCopies({ unique }) {
  const t = useT();
  if (!(unique?.entries > unique?.emails)) return null;
  return (
    <div data-testid="backup-label-copies" className="text-xs text-mail-text-muted">
      {t('settings.backup.status.copies', { done: formatCount(unique.entries_vault), total: formatCount(unique.entries) })}
    </div>
  );
}

function BackupAbout({ unique }) {
  const t = useT();
  const say = (title, text) => (
    <li key={text}>
      <div className="font-medium">{t(title)}</div>
      <p className="mt-0.5 text-xs text-mail-text-muted">{t(`settings.backup.status.${text}`)}</p>
    </li>
  );
  return (
    <div className="flex items-center justify-between gap-2 text-xs text-mail-text-muted">
      <span>{unique && t('settings.backup.status.eachOnce')}</span>
      <InfoPopover label={t('settings.backup.status.about')} data-testid="backup-about">
        <ul className="m-0 max-h-[60vh] list-none space-y-3 overflow-y-auto p-0">
          {say('settings.backup.status.aboutEmailsTitle', 'aboutEmails')}
          {say('settings.backup.status.aboutCopiesTitle', 'aboutCopies')}
          {say('settings.backup.account.verifyBackupCoverage', 'aboutCompare')}
          {say('settings.backup.status.aboutAgeTitle', 'aboutAge')}
          {say('settings.backup.status.aboutPauseTitle', 'aboutPause')}
        </ul>
      </InfoPopover>
    </div>
  );
}

/** Said only when each of the server's emails was matched with a copy in the
 *  backup folder, and nothing else in the vault is missing there. */
export function BackupArchived({ coverage }) {
  const t = useT();
  if (!allSaved(coverage) || coverage.unique.copied == null || lacking(coverage)) return null;
  const { emails, as_of: asOf } = coverage.unique;
  return (
    <div role="status" data-testid="backup-archived" className="flex items-start gap-2 rounded-lg border border-mail-success/20 bg-mail-success-tint p-3">
      <CheckCircle2 size={14} className="mt-0.5 flex-shrink-0 text-mail-success" />
      <div className="space-y-0.5 text-xs text-mail-text">
        <div className="text-sm font-semibold text-mail-success">{t('settings.backup.status.archived', { count: emails, n: formatCount(emails) })}</div>
        <div>{t('settings.backup.status.archivedMatched', { time: formatDateTime(asOf) })}</div>
        <div>{t('settings.backup.status.archivedDisconnect')}</div>
      </div>
    </div>
  );
}

/** What the backup folder lacks, why, and which emails. */
export function BackupMissing({ accountId, coverage, live }) {
  const t = useT();
  const [list, setList] = useState(null);
  const [error, setError] = useState(null);
  const count = lacking(coverage);
  if (!count) return null;
  const toggle = () => {
    if (list) { setList(null); return; }
    setError(null);
    send('backup.uncopied', { accountId }).then(setList).catch(e => setError(tErr(String(e?.message || e))));
  };
  const more = list ? list.count - list.emails.length : 0;
  return (
    <div data-testid="backup-missing" className="rounded-lg border border-mail-warning/20 bg-mail-warning-tint p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 basis-60 items-start gap-2">
          <AlertCircle size={14} className="mt-0.5 flex-shrink-0 text-mail-warning" />
          <div>
            <div className="text-sm font-semibold text-mail-warning">{t('settings.backup.status.boxTitle', { count, n: formatCount(count) })}</div>
            <div className="text-xs text-mail-text">
              {[coverage.why && tErr(coverage.why), t(`settings.backup.status.${live ? 'retryNow' : 'retryNext'}`)].filter(Boolean).join(' ')}
            </div>
          </div>
        </div>
        <Button variant="secondary" size="sm" className="text-xs" aria-expanded={!!list} onClick={toggle} data-testid="backup-missing-show">
          {t(`settings.backup.status.${list ? 'hide' : 'show'}`)}
        </Button>
      </div>
      {error && <div className="text-xs text-mail-warning">{error}</div>}
      {list && (
        <ul data-testid="backup-missing-list" className="max-h-64 overflow-y-auto divide-y divide-mail-border text-xs">
          {list.emails.map(m => (
            <li key={`${m.mailbox}/${m.uid}`} className="py-1.5">
              <div className="truncate text-mail-text"><Private>{m.subject || t('common.noSubject')}</Private></div>
              <div className="truncate text-mail-text-muted">
                <Private kind="email">{m.from?.name || m.from?.address || ''}</Private>
                {` · ${decodeImapUtf7(m.mailbox)}${m.date ? ` · ${formatDateTime(m.date)}` : ''}`}
              </div>
            </li>
          ))}
          {more > 0 && <li className="py-1.5 text-mail-text-muted">{t('settings.backup.status.more', { count: more, n: formatCount(more) })}</li>}
        </ul>
      )}
    </div>
  );
}

/** The run: folders done, and (not `compact`) every folder open right now. */
export function BackupRun({ run, testId, barTestId, compact = false, children }) {
  const t = useT();
  const total = run.totalFolders || 0;
  const done = run.doneFolders ?? run.completedFolders ?? 0;
  const open = run.openFolders || [];
  return (
    <div data-testid={testId} className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
        <span className="font-semibold text-mail-text">
          {total > 0 ? t('settings.backup.status.foldersDone', { done, total }) : t('settings.migration.starting')}
        </span>
        {total > 0 && (
          <span className="text-mail-text-muted">
            {t('settings.backup.status.foldersOpen', { open: open.length, waiting: Math.max(0, total - done - open.length) })}
          </span>
        )}
      </div>
      <Bar done={done} total={total} testId={barTestId} />
      {!compact && open.map(f => {
        const checking = f.to_check > 0;
        return (
          <div key={f.folder} data-testid="backup-open-folder" className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.2fr)] items-center gap-3 text-xs">
            <span className="truncate text-mail-text">{decodeImapUtf7(f.folder)}</span>
            <Bar thin done={checking ? f.checked : f.saved} total={checking ? f.to_check : f.to_save} />
            <span className="text-right text-mail-text-muted tabular-nums">
              {checking ? t('settings.backup.account.verifying', { checked: formatCount(f.checked), total: formatCount(f.to_check) })
                : f.to_save > 0 ? t('settings.backup.status.emailsOf', { done: formatCount(f.saved), total: formatCount(f.to_save) })
                  : t('settings.backup.status.listing')}
            </span>
          </div>
        );
      })}
      {children}
    </div>
  );
}
