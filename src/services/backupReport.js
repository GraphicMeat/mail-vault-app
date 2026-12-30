import { t } from '../i18n/index.js';
import { formatCount } from '../utils/formatCount';
import { formatDateTime } from '../utils/dateFormat';
import { mailboxLabel, decodeImapUtf7 } from '../utils/imapUtf7';
import { send } from './transport';

const flat = folders => folders.flatMap(f => [f, ...flat(f.children || [])]);

/** What a comparison with the server found, as text a person can keep beside
 *  the archive. `missing`: the reply of `backup.uncopied`. */
export function backupReportText({ account, data, folderPath, driveLocked, lastBackupTime, missing, version, at }) {
  const say = (key, params) => t(`settings.backup.report.${key}`, params);
  const { unique } = data;
  const hasFolder = data.external_available && !driveLocked;
  const plural = (key, n) => t(key, { count: n, n: formatCount(n) });
  const row = (label, value) => `  ${label}: ${value}`;

  const result = () => {
    if (!unique) return say('unknown');
    // An archive is in the backup folder alone.
    if (!data.archive && unique.vault < unique.emails) return plural('settings.backup.report.notInVault', unique.emails - unique.vault);
    if (!hasFolder && data.archive) return say('folderNotRead');
    if (!hasFolder) return plural('settings.backup.report.vaultOnly', unique.emails);
    if (unique.copied < unique.emails) return plural('settings.backup.report.notInFolder', unique.emails - unique.copied);
    return plural('settings.backup.status.archived', unique.emails);
  };

  const lines = [
    say('title'), '',
    row(t('settings.backup.restore.mboxAccount'), account.email),
    row(say('made'), `${formatDateTime(at)}${version ? ` (MailVault ${version})` : ''}`),
    ...(lastBackupTime > 0 ? [row(t('settings.backup.account.lastBackup'), formatDateTime(lastBackupTime))] : []),
    ...(folderPath ? [row(t('settings.backup.status.folder'), folderPath)] : []),
    ...(folderPath && !hasFolder ? [`  ${say('folderNotRead')}`] : []),
    '', result(), '',
  ];
  if (unique) {
    lines.push(
      say('emails'),
      row(t('settings.backup.verify.server'), formatCount(unique.emails)),
      ...(data.archive ? [] : [row(t('settings.backup.status.vault'), formatCount(unique.vault))]),
      ...(hasFolder ? [row(t('settings.backup.status.folder'), formatCount(unique.copied))] : []),
      row(say('checked'), formatCount(unique.checked)),
      '',
    );
  }
  lines.push(say('folders'));
  for (const f of flat(data.folders)) {
    if (!f.server_count && !f.app_count && !f.external_count) continue;
    const place = (label, have, held) => `${label} ${formatCount(have)}${held > have ? ` +${formatCount(held - have)}` : ''}`;
    lines.push(row(mailboxLabel(f.name) || decodeImapUtf7(f.path), [
      `${t('settings.backup.verify.server')} ${formatCount(f.server_count)}`,
      ...(data.archive ? [] : [place(t('settings.backup.status.vault'), f.app_have, f.app_count)]),
      ...(hasFolder ? [place(t('settings.backup.status.folder'), f.external_have, f.external_count)] : []),
    ].join(', ')));
  }
  lines.push(`  ${say('plus')}`);
  if (!data.exact) lines.push(`  ${t('settings.backup.verify.approx')}`);
  if (hasFolder && missing?.count > 0) {
    lines.push('', plural('settings.backup.status.boxTitle', missing.count));
    for (const m of missing.emails) {
      const from = m.from?.address || m.from?.name || '';
      lines.push(`  ${[m.date && formatDateTime(m.date), from, m.subject, decodeImapUtf7(m.mailbox)].filter(Boolean).join(' | ')}`);
    }
    const more = missing.count - missing.emails.length;
    if (more > 0) lines.push(`  ${plural('settings.backup.status.more', more)}`);
  }
  lines.push('', say('how'), '');
  return lines.join('\n');
}

/** Asks where to save the report and writes it. False: the person closed the dialog. */
export async function saveBackupReport(facts) {
  const missing = await send('backup.uncopied', { accountId: facts.account.id }).catch(() => null);
  const { getVersion } = await import('@tauri-apps/api/app');
  const version = await getVersion().catch(() => '');
  const { save } = await import('@tauri-apps/plugin-dialog');
  const { writeTextFile } = await import('@tauri-apps/plugin-fs');
  const at = Date.now();
  const path = await save({
    defaultPath: `mailvault-backup-report-${new Date(at).toISOString().slice(0, 10)}.txt`,
    filters: [{ name: t('settings.logs.textFiles'), extensions: ['txt'] }],
  });
  if (!path) return false;
  await writeTextFile(path, backupReportText({ ...facts, missing, version, at }));
  return true;
}
