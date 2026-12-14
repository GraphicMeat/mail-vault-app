import { send } from './transport.js';
import { t } from '../i18n/index.js';
import { listenTo } from './listenTo.js';

/**
 * Import from Outlook (PST, OST, OLM) and Thunderbird profiles is a daemon job
 * (src-daemon/src/mail_import_job.rs): `mail_import_start` answers `{jobId}`
 * at once, the job reports by `mail-import-progress`, and the routes below
 * list and stop it. The daemon reads the source, routes and counts; the app
 * picks the source and shows what the daemon says.
 */

/** Where Outlook and Thunderbird keep their stores on this computer (existing dirs only). */
export const discover = () => send('mail_import_discover', {});
/** The source's kind, accounts and folders with their counts; no message bodies. */
export const scan = (sourcePath) => send('mail_import_scan', { sourcePath });
export const start = (params) => send('mail_import_start', params);
/** The daemon's jobs (in memory: a restarted daemon has none). Rejects when it cannot say. */
export const status = () => send('mail_import_status', {}).then((r) => r?.jobs || []);
export const cancel = (jobId) => send('mail_import_cancel', { jobId });

/**
 * The accounts with an import running, kept by the chip (MailImportProgress)
 * from the daemon's events and status. The folder menu reads it: a local
 * folder is not deleted while an import may be filling it.
 */
export const runningAccounts = new Set();

const text = (e) => String(e?.message ?? e ?? '');

// The daemon's codes, as catalog words. Its text after the code names paths
// and internals, and never reaches the user.
const CODES = [
  'E_MAIL_IMPORT_UNKNOWN_FORMAT', 'E_MAIL_IMPORT_UNREADABLE', 'E_MAIL_IMPORT_LOCKED', 'E_MAIL_IMPORT_ACCESS_DENIED',
  'E_MAIL_IMPORT_RUNNING', 'E_MAIL_IMPORT_NOT_FOUND', 'E_MAIL_IMPORT_NO_FOLDERS', 'E_MAIL_IMPORT_FOLDER_FAILED',
  'E_VAULT_UNAVAILABLE',
];
export function errorKey(e, fallback = 'mailImport.failed') {
  const msg = text(e);
  // The account is being changed elsewhere (a keychain save, a removal): the
  // daemon answers with the catalog key itself.
  if (msg.startsWith('errors.keychainBusy')) return 'errors.keychainBusy';
  const code = CODES.find((c) => msg === c || msg.startsWith(`${c}:`));
  return code ? `errors.${code}` : fallback;
}

/** A refusal the daemon gives a path it may not read unpicked (the sandbox). */
export const isAccessProblem = (e) => /^E_MAIL_IMPORT_(ACCESS_DENIED|UNREADABLE)\b/.test(text(e));

// WebDriver cannot drive the native open panel, so under VITE_E2E a spec
// injects the source (as `__MV_MBOX_SOURCE__` does for the MBOX import). The
// flag is compiled out of a shipped build.
const injected = () => (import.meta.env.VITE_E2E === '1' ? window.__MV_MAIL_IMPORT_SOURCE__ : null);

/** The native open panel for an Outlook file; null when cancelled. */
export async function pickOutlookFile(defaultPath) {
  const seam = injected();
  if (seam) return seam;
  const { open } = await import('@tauri-apps/plugin-dialog');
  return open({
    ...(defaultPath ? { defaultPath } : {}),
    filters: [{ name: t('mailImport.outlookFiles'), extensions: ['pst', 'ost', 'olm'] }],
    multiple: false,
  });
}

/** The native folder panel for a Thunderbird profile (or one of its mail folders); null when cancelled. */
export async function pickThunderbirdFolder(defaultPath) {
  const seam = injected();
  if (seam) return seam;
  const { open } = await import('@tauri-apps/plugin-dialog');
  return open({ ...(defaultPath ? { defaultPath } : {}), directory: true, multiple: false });
}

export const onProgress = (cb) => listenTo('mail-import-progress', cb);
/** A restarted daemon: its jobs are gone (no journal), and the list says so. */
export const onDaemonReconnected = (cb) => listenTo('daemon-reconnected', cb);
