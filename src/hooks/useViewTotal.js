import { useViewStore } from '../stores/viewStore';

/// How many messages the open view holds, from the daemon (the rows on screen
/// are the pages scrolled to so far), or undefined with no view open or every
/// row of it listed: then the rows are the count. The number the run that
/// found the rows gave, whatever it was narrowed to (a folder, unread): a
/// count asked for at another moment disagrees with them.
export function useViewTotal() {
  return useViewStore(s => (s.activeViewId && s.moreCursor ? s.foundTotal : undefined));
}
