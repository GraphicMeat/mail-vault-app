// A renamed or deleted folder leaves its pin behind. The pin is dropped when the server's own
// folder list for that account arrives, the one moment the list and its account are known to belong
// together; an empty or missing list says nothing and prunes nothing. One listing that lacks a pinned
// folder is not enough either: a partial answer or a fallback list can miss a folder that is still
// there. A pin goes when two listings in a row lack its folder.
import { useSettingsStore } from '../../stores/settingsStore';

// `${accountId}\0${path}` -> how many listings in a row lacked that pinned folder. In memory only: a
// restart starts every count over, which can only keep a pin longer.
const misses = new Map();
const MISSES_TO_DROP = 2;

const flatPaths = (nodes, out = []) => {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (typeof node?.path === 'string') out.push(node.path);
    if (node?.children?.length) flatPaths(node.children, out);
  }
  return out;
};

/** Drop `accountId`'s pins that the last two server listings (`mailboxes`, nested or flat) both lacked. */
export function prunePinsToServerList(accountId, mailboxes) {
  const paths = flatPaths(mailboxes);
  if (!accountId || !paths.length) return;
  const listed = new Set(paths);
  const pins = useSettingsStore.getState().pinnedFolders?.[accountId] || [];
  const keep = [...paths];
  for (const path of pins) {
    const key = `${accountId}\u0000${path}`;
    if (listed.has(path)) { misses.delete(key); continue; }
    const count = (misses.get(key) || 0) + 1;
    if (count >= MISSES_TO_DROP) { misses.delete(key); continue; }
    misses.set(key, count);
    keep.push(path);
  }
  useSettingsStore.getState().prunePinnedFolders(accountId, keep);
}

/** Tests: forget every count. */
export function _resetPinMisses() {
  misses.clear();
}
