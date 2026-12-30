import { create } from 'zustand';
import { t } from '../i18n/index.js';
import { formatCount } from '../utils/formatCount';
import { formatDateTime } from '../utils/dateFormat';
import { decodeImapUtf7 } from '../utils/imapUtf7';
import { runDaemonJob } from './attachmentExport';
import { send } from './transport';

// The records archive of an account on the backup folder. Calls that use the folder go through the
// shell, which holds its access (`src-tauri/src/records.rs`); the daemon does the work.
export const RECORDS_PROGRESS = 'records-progress';

const invoke = async (command, args) => window.__TAURI__.core.invoke(command, args);
const of = account => ({ accountId: account.id, email: account.email });
const call = (method, account, params = {}) => invoke('records_call', { method, params: { ...of(account), ...params } });

export const getRecords = account => call('backup.records.get', account);
export const changeRecords = (account, change) => call('backup.records.change', account, { change });
export const recordsLog = (account, params) => call('backup.records.log', account, params);
export const expiredRecords = account => call('backup.records.expired', account);
export const newRecoveryCode = () => send('backup.records.code', {});
export const cancelRecordsJob = jobId => send('backup.records.cancel', { jobId });

/** The job of each account, `{ jobId, kind, done, total }`: one at a time. */
export const useRecordsJobs = create(() => ({}));
export const setRecordsJob = (accountId, job) => useRecordsJobs.setState({ [accountId]: job });

/** Run a job (`settle`, `check`, `list`, `export`, `delete`) and answer its result. `folder`: the
 *  folder picked for an export. */
export async function runRecordsJob(account, work, folder = null) {
  const show = job => setRecordsJob(account.id, job && { kind: work.kind, ...job });
  try {
    return await runDaemonJob(RECORDS_PROGRESS, jobId => {
      show({ jobId, done: 0, total: 0 });
      return invoke('records_start', { params: { ...of(account), jobId, work }, folder });
    }, (done, total, jobId) => show({ jobId, done, total }));
  } finally {
    show(null);
  }
}

const say = (key, params) => t(`records.report.${key}`, params);
const counted = (key, n) => say(key, { count: n, n: formatCount(n) });
const LISTS = ['changed', 'missing', 'unknown', 'unreadable'];

/** One line on a check, for the card. */
export function recordsVerdict(report) {
  if (report.good) return counted('good', report.unchanged);
  const wrong = LISTS.filter(key => report[key].length).map(key => counted(key, report[key].length));
  if (report.faults.length || report.lostLine || report.seals.broken || report.badStamps) wrong.unshift(say('logBad'));
  return wrong.join(' ');
}

/** A check as text a person can keep. `report`: the daemon's (`records/check.rs`), with `at`. */
export function recordsReportText({ account, report, version }) {
  const row = (label, value) => `  ${label}: ${value}`;
  const lines = [
    say('title'), '',
    row(t('settings.backup.restore.mboxAccount'), account.email),
    row(say('made'), `${report.at ? formatDateTime(report.at) : ''}${version ? ` (MailVault ${version})` : ''}`),
    '', recordsVerdict(report), '',
    say('log'),
    row(say('lines'), formatCount(report.lines)),
    ...report.faults.map(fault => `  ${say('fault', { line: fault.line })}`),
    ...(report.lostLine ? [`  ${say('lost', { line: report.lostLine })}`] : []),
    report.seals.broken ? `  ${say('sealBroken', { line: report.seals.broken })}`
      : report.seals.right ? `  ${counted('sealsRight', report.seals.right)}` : `  ${say('sealsUnchecked')}`,
    ...(report.stamp ? [`  ${say('stamped', { line: report.stampedLine, time: formatDateTime(report.stamp.at * 1000) })}`] : []),
    ...(report.badStamps ? [`  ${counted('badStamps', report.badStamps)}`] : []),
    row(say('head'), report.head),
    `  ${say('headHint')}`,
    '', say('files'),
    row(say('checked'), formatCount(report.files)),
    row(say('unchanged'), formatCount(report.unchanged)),
    ...(report.found ? [`  ${counted('found', report.found)}`] : []),
  ];
  for (const key of LISTS) {
    if (!report[key].length) continue;
    lines.push('', counted(key, report[key].length));
    for (const item of report[key]) lines.push(`  ${decodeImapUtf7(item.folder)} | ${item.uid}${item.line ? ` | ${say('line', { line: item.line })}` : ''}`);
  }
  lines.push('', say('how'), '');
  return lines.join('\n');
}

export async function appVersion() {
  const { getVersion } = await import('@tauri-apps/api/app');
  return getVersion().catch(() => '');
}

/** Asks where to save `text` and writes it. False: the person closed the dialog. */
export async function saveTextAs(defaultPath, text, filter = { name: t('settings.logs.textFiles'), extensions: ['txt'] }) {
  const { save } = await import('@tauri-apps/plugin-dialog');
  const { writeTextFile } = await import('@tauri-apps/plugin-fs');
  const path = await save({ defaultPath, filters: [filter] });
  if (!path) return false;
  await writeTextFile(path, text);
  return true;
}
