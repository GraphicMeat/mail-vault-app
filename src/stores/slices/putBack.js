// Put back on server: which vault copies can go back, and where.
//
// A message whose only copy is the vault one because its server copy is gone:
// this app deleted it (`serverDeleted`) or the server lost it (`serverAbsent`).
// A message that was never on a server (a staged send, a local draft) and one
// of a vault-only folder have no server folder to go back to. The daemon does
// the work (`messages.put_back`) and checks the same rules again.
//
// Outlook (Graph) accounts stay local-only: Graph creates a message from MIME
// as a draft, and a restore must never come back as one. A JMAP account
// (`isJmapAccount`) is offered it like an IMAP one: the daemon puts the copy
// back over its JMAP session (the label back on an email that still exists,
// else the vault's bytes imported into the folder).
//
// Off on the phone: its engine has no put back.
//
// A store helper, not a util: it reads custody and the row's place. Facts
// builders in utils/ take its answer as an input (quickActionFacts' rowFacts).
import { custodyProof } from './custody';
import { resolveEmailLocation, inLocalFolder } from './unifiedHelpers';
import { isGraphAccount } from '../../services/graphConfig';

const SERVER_LOST = new Set(['we-deleted', 'server-lost-it']);

const graphAccount = (state, accountId) => isGraphAccount(state?.accounts?.find(account => account.id === accountId));

/** Whether this row's vault copy can go back on the server. */
export function canPutBack(email, state) {
  if (import.meta.env.ARIA_PHONE) return false;
  if (!email?.isArchived || !SERVER_LOST.has(custodyProof(email))) return false;
  if (email._insightsReadOnly || email._insightsNoServerActions) return false;
  const location = resolveEmailLocation(email, state);
  if (!location || inLocalFolder(email, state)) return false;
  return !graphAccount(state, location.accountId);
}

/** The messages of `emails` that can go back, as `{ accountId, mailbox, uid }`. */
export function putBackTargets(emails, state) {
  return (emails || []).filter(email => canPutBack(email, state)).map(email => {
    const { accountId, mailbox } = resolveEmailLocation(email, state);
    return { accountId, mailbox, uid: email.uid };
  });
}

/** Whether every account of `locations` can take a put back (none is Outlook). */
export function accountsCanPutBack(locations, state) {
  return !import.meta.env.ARIA_PHONE && !(locations || []).some(location => location && graphAccount(state, location.accountId));
}
