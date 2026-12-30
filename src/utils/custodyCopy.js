import { t } from '../i18n/index.js';
import { formatCount } from './formatCount.js';
// The words this product uses for where a message lives, in one place.
//
// PRODUCT.md fixes the vocabulary: the place a copy is kept is "your vault",
// the place it came from is "the server", and the external mirror is "your
// backup drive". The app used to say "this computer", "your device" and
// "locally archived" for the same thing in different dialogs, so the
// per-message state glyph and the confirmation about that message disagreed.
//
// The delete confirmations also used to claim "This cannot be undone" for
// every server delete. "Deleted emails" keeps a copy of those for a while, so it
// is said only when nothing keeps one ("Delete everywhere"). Deleting
// from a server is a supported, encouraged operation here — over-warning
// about the safe case teaches people to click through the warning that
// matters. Say which of the three cases they are in instead.

// On the phone no delete is final at once: mail that leaves the server for good, a purge and the
// only copy in the vault all stay in Deleted emails for a while (engine `deleted_bin`).
const onPhone = () => import.meta.env.ARIA_PHONE;

/** What a purge does, in the phone's words; null on the desktop, whose purge keeps no copy. */
export const phonePurgeClause = () => onPhone() ? `${t('mobile.custody.everyCopyGoes')} ${t('mobile.custody.keptInBin')}` : null;

/** What deleting a message that is nowhere but in the vault does. */
const onlyCopyClause = () => t(onPhone() ? 'mobile.custody.onlyInVault' : 'viewer.emailOnlyExistsLocalArchive');

/**
 * What a server delete costs, given how many of the messages the vault holds.
 * Written to follow a lead clause that already named the action and the count.
 *
 * @param {number} total   messages the delete will touch
 * @param {number} inVault how many of them already have a vault copy
 * @param {{putBack?: boolean}} [options] `putBack` false: the account cannot
 *        take a copy back (Outlook, `stores/slices/putBack.js`), so none is promised
 */
export function vaultClause(total, inVault, { putBack = true } = {}) {
  if (inVault < total && onPhone()) return t('mobile.custody.keptInBin');
  if (inVault === 0) {
    return t('custody.noCopyVaultSoCannot');
  }
  if (inVault >= total) {
    if (!putBack) return total === 1 ? t('custody.vaultKeepsCopy') : t('custody.vaultKeepsCopies');
    return total === 1
      ? t('custody.vaultKeepsCopyPutBack')
      : t('custody.vaultKeepsCopiesPutThem');
  }
  const exposed = total - inVault;
  return t('custody.someOnlyOnServer', { count: exposed, inVault: formatCount(inVault), exposed: formatCount(exposed) });
}

// The delete rule (owner decision 1) moves a message deleted outside Trash to
// Trash; only a delete inside Trash, or in an account with no Trash, takes it
// off the server. "Leaves the server" and "cannot be undone" are said only
// then (`serverDeleteDisposition`).

/**
 * What a server delete does, as the sentence after the question: a move to
 * Trash, gone for good (the vault clause), or, when the folder list cannot
 * tell, both rules and no claim.
 *
 * @param {'trash'|'permanent'|'unknown'} disposition `serverDeleteDisposition`
 */
export function serverDeleteClause(total, inVault, disposition = 'permanent', options) {
  if (disposition === 'trash') return t('custody.deleteMovesToTrash');
  if (disposition === 'unknown') return t(onPhone() ? 'mobile.custody.trashOrBin' : 'custody.deleteMovesToTrashOrGone');
  return vaultClause(total, inVault, options);
}

/** Confirmation body for "Delete from server" on a row or a thread. */
export function describeServerDelete(total, inVault, disposition = 'permanent', options) {
  if (disposition !== 'permanent') return serverDeleteClause(total, inVault, disposition, options);
  const lead = total === 1
    ? t('custody.emailLeavesServer')
    : t('custody.theseEmailsLeaveServer', { total: formatCount(total) });
  return `${lead} ${vaultClause(total, inVault, options)}`;
}


/** The confirm for dropping vault copies. When one is the only copy, that is a delete, and it says so. */
export function describeVaultRemoval(onlyCopy) {
  return onlyCopy
    ? { title: t('viewer.deleteEmail'), description: onlyCopyClause(), confirmLabel: t('common.delete') }
    : { title: t('viewer.unarchiveEmail'), description: t('viewer.cachedCopyRemovedEmailStill'), confirmLabel: t('rowMenu.unarchive') };
}

/**
 * The reader's "Delete email?" body for one message: the reading pane, the
 * thread, the chat bubbles and the full view all ask it. A message in a folder
 * kept only on this computer (an MBOX import) has no server copy to delete and
 * no vault copy that stays: it goes to the deleted bin, and the body says so.
 * `disposition` (`serverDeleteDisposition`) says whether a server delete is a
 * move to Trash or permanent.
 */
export function describeReaderDelete({ localOnly = false, localFolder = false, archived = false, disposition = 'permanent' } = {}) {
  if (localFolder) return t('viewer.localFolderDeleteToBin');
  if (localOnly) return onlyCopyClause();
  if (archived) return t('viewer.emailArchivedLocallyDeletingServer');
  if (onPhone()) return describeServerDelete(1, 0, disposition);
  return disposition === 'permanent' ? t('viewer.emailPermanentlyDeletedServer') : serverDeleteClause(1, 0, disposition);
}


// Which label each scope earns. Also the gate: a scope with no copy of our own
// has no entry, and a caller with no entry has no item to render.
const PURGE_LABEL_KEY = {
  v: 'rowMenu.deleteVault',
  vb: 'rowMenu.deleteVaultBackup',
  b: 'rowMenu.deleteBackup',
  sv: 'rowMenu.deleteServerVault',
  sb: 'rowMenu.deleteServerBackup',
  svb: 'rowMenu.deleteServerVaultBackup',
};

/**
 * "Delete everywhere", named for the places this message is actually in.
 *
 * The purge itself is unchanged — it clears the server, the vault and the
 * backup mirror in that order — but saying "Delete everywhere" over a message
 * the vault has never held offers to destroy something that is not there, and
 * the row menu offered exactly that on every server-only message: the same
 * work as the "Delete from server" one line above it, under a name claiming
 * far more, over a confirmation that promised to clear a vault and a backup
 * drive that had never held it.
 *
 * @param {{server:boolean, vault:boolean, backup:boolean}} scope where the
 *        messages this row acts on live, ORed over the whole set
 * @param {number} total how many messages that is
 * @returns {{label:string, title:string, description:string}|null}
 *          null when nothing but the server holds them — no item belongs here
 */
export function describePurge({ server = false, vault = false, backup = false } = {}, total = 1) {
  const key = PURGE_LABEL_KEY[`${server ? 's' : ''}${vault ? 'v' : ''}${backup ? 'b' : ''}`];
  if (!key) return null;
  return {
    label: t(key),
    // One title for all six scopes: the button under it already names the
    // places, and six more translated question forms buy nothing.
    title: t('rowMenu.deletePermanently2'),
    // `count` is the raw number — a formatted one selects no plural category
    // and renders the key itself.
    description: phonePurgeClause() ?? t('custody.purgeNothingLeft', { count: total }),
  };
}

/**
 * The reader's "Delete everywhere". A row hides it over a message only the
 * server holds (Delete from server sits beside it); the reader offers it
 * whatever the custody, and may have no other delete on its bar. There the
 * purge reaches the one place that holds the message, named as such.
 *
 * @returns {{label:string, title:string, description:string}|null}
 *          null when nothing holds them
 */
export function describeReaderPurge(scope = {}, total = 1) {
  const copy = describePurge(scope, total);
  if (copy || !scope.server) return copy;
  return {
    label: t('rowMenu.deleteServer'),
    title: t('rowMenu.deletePermanently2'),
    description: phonePurgeClause() ?? t('custody.purgeNothingLeft', { count: total }),
  };
}
