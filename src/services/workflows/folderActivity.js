// Smart folder mode needs each folder's newest message date. The daemon reads it from the search
// index (`folders.activity`); this only asks and stores the answer, nothing is computed here.
// Fire and forget: a missing, failed or late answer leaves `folderActivity` as it was, and the
// reader counts a folder without a date as active.
import { send } from '../transport';

const generations = new Map();
// The last question asked per account: { key, at }. The same folders of the same account asked again
// within this long is dropped: a folder list stored anew with the same folders asks nothing new.
const recent = new Map();
const REPEAT_MS = 10_000;

function flatPaths(nodes, out = []) {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (typeof node?.path === 'string') out.push({ path: node.path });
    if (node?.children?.length) flatPaths(node.children, out);
  }
  return out;
}

/** Ask for the newest message date of every folder of `accountId` and store it under
 *  `folderActivity[accountId]`: `{ [path]: ms }`, or `null` when the daemon cannot say. */
export async function refreshFolderActivity(accountId, mailboxes) {
  // ponytail: the phone's engine has no `folders.activity` yet, so every folder counts as active
  // there; map it in the bridge once the engine can answer.
  if (!accountId || import.meta.env.ARIA_PHONE) return;
  const paths = flatPaths(mailboxes);
  const key = paths.map(box => box.path).sort().join('\u0000');
  const last = recent.get(accountId);
  if (last && last.key === key && Date.now() - last.at <= REPEAT_MS) return;
  const asked = { key, at: Date.now() };
  recent.set(accountId, asked);
  const generation = (generations.get(accountId) || 0) + 1;
  generations.set(accountId, generation);
  const { useMailStore } = await import('./boundStore');
  let result;
  try {
    result = await send('folders.activity', { accountId, mailboxes: paths });
  } catch (error) {
    // A failed question may be asked again at once.
    if (recent.get(accountId) === asked) recent.delete(accountId);
    console.warn('[folderActivity] refresh failed:', error);
    return;
  }
  const activity = result?.activity && typeof result.activity === 'object' && !Array.isArray(result.activity)
    ? Object.fromEntries(Object.entries(result.activity).filter(([, ms]) => Number.isFinite(ms)))
    : null;
  useMailStore.setState(state => {
    if (generations.get(accountId) !== generation) return state;
    if (!state.accounts?.some(account => account.id === accountId)) return state;
    return { folderActivity: { ...(state.folderActivity || {}), [accountId]: activity } };
  });
}

/** Tests: forget the questions asked. */
export function _resetFolderActivity() {
  recent.clear();
  generations.clear();
}
