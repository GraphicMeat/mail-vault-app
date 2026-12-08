// A renamed or deleted folder leaves its pin behind. The pin is dropped when the server's own
// folder list for that account arrives, the one moment the list and its account are known to belong
// together; an empty or missing list says nothing and prunes nothing.
import { useSettingsStore } from '../../stores/settingsStore';

const flatPaths = (nodes, out = []) => {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (typeof node?.path === 'string') out.push(node.path);
    if (node?.children?.length) flatPaths(node.children, out);
  }
  return out;
};

/** Drop `accountId`'s pins that name no folder of `mailboxes` (the server's list, nested or flat). */
export function prunePinsToServerList(accountId, mailboxes) {
  const paths = flatPaths(mailboxes);
  if (!accountId || !paths.length) return;
  useSettingsStore.getState().prunePinnedFolders(accountId, paths);
}
