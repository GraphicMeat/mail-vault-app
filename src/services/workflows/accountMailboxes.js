// The account tree draws every account's folders at once, but the store holds the folder list of the
// account on screen only. The others are read from what the cache already saved (the same read the
// account switch makes): no server call, nothing written to the cache, so expanding is instant.
import { getAccountCacheMailboxes } from '../cacheManager';
import { getCachedMailboxes } from '../db';

const inflight = new Map();
const missed = new Map();
// A list nobody has saved yet is asked again no sooner than this.
const RETRY_MS = 5000;

/**
 * Put `accountId`'s saved folder list in `accountMailboxes[accountId]`. Skips an account already held
 * (unless `force`, for one that just stopped being the one on screen and may have changed) and one
 * being read; an account with no saved list stays absent, which the tree shows as loading.
 */
export async function loadAccountMailboxes(accountId, { force = false } = {}) {
  if (!accountId || inflight.has(accountId)) return;
  const { useMailStore } = await import('./boundStore');
  if (!force && useMailStore.getState().accountMailboxes?.[accountId]?.length) return;
  if (Date.now() - (missed.get(accountId) || 0) < RETRY_MS) return;
  const read = (async () => {
    let list = getAccountCacheMailboxes(accountId);
    if (!list?.length) list = await getCachedMailboxes(accountId).catch(() => null);
    if (!list?.length) { missed.set(accountId, Date.now()); return; }
    missed.delete(accountId);
    useMailStore.setState(state => (state.accounts?.some(account => account.id === accountId)
      ? { accountMailboxes: { ...(state.accountMailboxes || {}), [accountId]: list } } : state));
  })().finally(() => inflight.delete(accountId));
  inflight.set(accountId, read);
  await read;
}
