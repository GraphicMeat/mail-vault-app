import { useViewStore } from '../stores/viewStore';

/// How many messages the open view holds, from the daemon (the rows on screen
/// are one page), or undefined with no view open. Under the Unread filter it is
/// what the view's unread run found; narrowed to one of its folders, that
/// folder's count.
export function useViewTotal(unreadOnly) {
  return useViewStore(s => {
    if (!s.activeViewId) return undefined;
    if (unreadOnly) return s.foundTotal;
    if (s.activeFolderKey) return s.viewFolders?.find(folder => folder.key === s.activeFolderKey)?.count;
    return s.counts[s.activeViewId];
  });
}
