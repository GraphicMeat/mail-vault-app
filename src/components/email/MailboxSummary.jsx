import React from 'react';
import { t } from '../../i18n/index.js';
import { formatCount } from '../../utils/formatCount';

// Archive, Back up & Delete keeps a message on the server unless both the vault and the
// backup drive proved they hold it. A clean run (nothing kept) has nothing to say: the
// list already shows the mail gone. Otherwise say how many were removed and, per reason,
// how many stayed: the drive could not be reached, the drive's copy did not match, the
// vault could not confirm its own copy, or the server refused the delete itself.
export function formatArchiveBackupDeleteOutcome(result) {
  if (!result) return null;
  const { removed = 0, keptNotArchived = 0, keptBackupUnreachable = 0, keptCopyMismatch = 0, keptDeleteFailed = 0 } = result;
  if (!keptNotArchived && !keptBackupUnreachable && !keptCopyMismatch && !keptDeleteFailed) return null;

  const clauses = [t('bulk.result.removedFromServer', { total: formatCount(removed) })];
  if (keptBackupUnreachable > 0) clauses.push(t('bulk.result.keptBackupUnreachable', { count: keptBackupUnreachable }));
  if (keptCopyMismatch > 0) clauses.push(t('bulk.result.keptCopyMismatch', { count: keptCopyMismatch }));
  if (keptNotArchived > 0) clauses.push(t('bulk.result.keptNotArchived', { count: keptNotArchived }));
  if (keptDeleteFailed > 0) clauses.push(t('bulk.result.keptDeleteFailed', { count: keptDeleteFailed }));
  return clauses.join(' ');
}

// The header's one line about how much of the mailbox is on screen.
//
// `shown` is what the list draws, `loaded` the window the store holds, `total`
// what the server says the mailbox has. With the unread filter on, the honest
// claim is about the loaded window only — the filter cannot see a message that
// was never fetched, so "12 unread" on a half-loaded 15k mailbox would be a
// promise the app can't keep.
export function formatListCount({ shown, loaded, total, unreadOnly }) {
  if (unreadOnly) {
    return loaded < total
      ? t('list.unreadLoaded', { shown: formatCount(shown), loaded: formatCount(loaded) })
      : t('list.unread', { shown: formatCount(shown) });
  }
  return shown < total
    ? t('list.emails', { shown: formatCount(shown), total: formatCount(total) })
    : t('list.emails2', { total: formatCount(total) });
}

export function MailboxHeaderSummary({ summary, scope, dateRange, searchActive }) {
  return <div className="mail-list-summary text-xs text-mail-text-muted">
    <span data-testid="email-list-count" className="truncate" title={summary}>{summary}</span>
    {scope && <span className="truncate" title={scope}>{scope}</span>}
    {!searchActive && dateRange && <span className="mail-list-date-range truncate" title={dateRange}>{dateRange}</span>}
  </div>;
}

export function MailboxCustodyStatus({ vaultShare, vaultShareLabel, searchActive }) {
  return <div data-testid="email-list-custody-status" className="mail-list-custody-status">
    {vaultShare && !searchActive && <>
      <span className="custody-meter" aria-hidden="true">
        <span style={{ transform: `scaleX(${vaultShare.pct / 100})` }} />
      </span>
      <span data-testid="email-list-vault-share" className="truncate flex-1 text-xs text-mail-text-muted" title={vaultShareLabel}>
        {vaultShareLabel}
      </span>
    </>}
  </div>;
}
