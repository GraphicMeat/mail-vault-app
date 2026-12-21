// Export .eml: an archived message's own file, byte for byte. Desktop saves it where the person
// picks, the phone hands it to the share sheet (exportSaver).
import { getVerifiedRawSource } from '../db';
import { isRowArchived } from '../../utils/quickActionFacts';
import { resolveEmailLocation } from '../../stores/slices/unifiedHelpers';
import { t } from '../../i18n/index.js';
import { singleName, dedupeNames } from '../export/exportNaming';
import { saveOneFile, saveFilesToDirectory } from '../export/exportSaver';

async function read(email, { accountId, mailbox }) {
  const { b64, error } = await getVerifiedRawSource(accountId, mailbox, email.uid, email);
  if (!b64) throw new Error(error || t('errors.noRawSource'));
  return b64;
}

/** Exports the archived messages among `emails`; the others have no file and are left out. */
export async function exportEml(emails, state) {
  const kept = emails.map(email => ({ email, at: resolveEmailLocation(email, state) }))
    .filter(({ email, at }) => at && isRowArchived(email, state));
  const names = dedupeNames(kept.map(({ email }) =>
    singleName({ ...email, date: new Date(email.date || email.internalDate || 0) }, 'eml')));
  const title = t('rowMenu.exportEml');
  if (kept.length === 1) return saveOneFile({ name: names[0], base64: await read(kept[0].email, kept[0].at) }, title);
  if (!kept.length) return null;
  const saved = await saveFilesToDirectory(kept.map(({ email, at }, i) => ({ name: names[i], read: () => read(email, at) })), title);
  if (saved?.failed) throw new Error(t('export.dialog.exportFailed', { err: saved.failed.join(', ') }));
  return saved;
}
