// The account tree draws every account's folders at once, but the store holds the folder list of the
// account on screen only. The others are read from what the cache already saved (the same read the
// account switch makes): no server call, nothing written to the cache, so expanding is instant.
import { getAccountCacheMailboxes } from '../cacheManager';
import { getCachedMailboxes } from '../db';
import { useSettingsStore } from '../../stores/settingsStore';

const inflight = new Map();
const missed = new Map();
const retries = new Map();
// A list nobody has saved yet is asked again no sooner than this, then at twice the wait each time.
const RETRY_MS = 5000;
const MAX_RETRY_MS = 5 * 60 * 1000;

/**
 * Put `accountId`'s saved folder list in `accountMailboxes[accountId]`. Skips an account already held
 * (unless `force`, for one that just stopped being the one on screen and may have changed) and one
 * being read. An account with no saved list gets an explicit `null` (the tree says "No folders yet"
 * and offers its Inbox; absent means still loading), and is asked again on a timer while the account
 * tree is the folder mode: nothing else in the sidebar changes when the cache fills.
 */
export async function loadAccountMailboxes(accountId, { force = false } = {}) {
  if (!accountId || inflight.has(accountId)) return;
  const { useMailStore } = await import('./boundStore');
  if (!force && useMailStore.getState().accountMailboxes?.[accountId]?.length) return;
  if (Date.now() - (missed.get(accountId) || 0) < RETRY_MS) return;
  const read = (async () => {
    let list = getAccountCacheMailboxes(accountId);
    if (!list?.length) list = await getCachedMailboxes(accountId).catch(() => null);
    const known = state => state.accounts?.some(account => account.id === accountId);
    if (!list?.length) {
      missed.set(accountId, Date.now());
      useMailStore.setState(state => (known(state) && !state.accountMailboxes?.[accountId]?.length
        ? { accountMailboxes: { ...(state.accountMailboxes || {}), [accountId]: null } } : state));
      scheduleRetry(accountId, useMailStore);
      return;
    }
    missed.delete(accountId);
    clearRetry(accountId);
    useMailStore.setState(state => (known(state)
      ? { accountMailboxes: { ...(state.accountMailboxes || {}), [accountId]: list } } : state));
  })().finally(() => inflight.delete(accountId));
  inflight.set(accountId, read);
  await read;
}

function clearRetry(accountId) {
  const pending = retries.get(accountId);
  if (pending) clearTimeout(pending.timer);
  retries.delete(accountId);
}

function scheduleRetry(accountId, useMailStore) {
  const previous = retries.get(accountId);
  if (previous?.timer) clearTimeout(previous.timer);
  const wait = previous ? Math.min(previous.wait * 2, MAX_RETRY_MS) : RETRY_MS;
  const timer = setTimeout(() => {
    retries.set(accountId, { wait, timer: null });
    const state = useMailStore.getState();
    const stillMissing = state.accounts?.some(account => account.id === accountId) && !state.accountMailboxes?.[accountId]?.length;
    if (!stillMissing || useSettingsStore.getState().sidebarFolders !== 'tree') { retries.delete(accountId); return; }
    loadAccountMailboxes(accountId).catch(() => {});
  }, wait);
  retries.set(accountId, { wait, timer });
}

/** Tests: forget every miss and cancel every pending retry. */
export function _resetAccountMailboxes() {
  for (const accountId of [...retries.keys()]) clearRetry(accountId);
  missed.clear();
  inflight.clear();
}
