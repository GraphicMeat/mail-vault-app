import { deskText } from './translate.js';
import { useLayoutEffect, useMemo, useRef } from 'react';

// The app's shortcut and deletion workflows live outside EmailList. Give them
// the last committed list, including its sort order and active Explorer branch.
// An empty list is authoritative. Only fall back to the store outside this UI.
let current;
export const visibleMail = () => current?.ordered;
export const listScope = () => current?.scope;
export const visibleExplorer = () => current?.explorer;

function orderedMail(eligible, rows, keyOf) {
  const ordered = new Map();
  for (const { thread, email } of rows) {
    const members = thread ? [...thread.emails].reverse() : [email];
    for (const message of members) {
      const key = keyOf(message);
      if (eligible.has(key)) ordered.set(key, eligible.get(key));
    }
  }
  return [...ordered.values()];
}

export function useShownMail({ shown, rows, origin, scope, explorer, keyOf, store }) {
  const previous = useRef();
  const eligible = useMemo(() => new Map(shown.map((m) => [keyOf(m), m])), [shown, keyOf, scope]);
  const ordered = useMemo(
    () => (rows ? orderedMail(eligible, rows, keyOf) : [...eligible.values()]),
    [eligible, rows, keyOf],
  );
  useLayoutEffect(() => {
    const before = previous.current;
    const next = { ordered, eligible, scope, explorer, origin };
    current = previous.current = next;
    // A deliberate pick in the reader may include a Sent reply. Keep it
    // through ordinary repaints, but don't carry it across a scope change.
    const { selectedEmailIds: keys, selectedEmailSnapshots, setSelection } = store.getState();
    if (before && keys.size) {
      // Single-folder keys can be bare UIDs. Matching the same number in
      // the destination mailbox does not identify the original email.
      const keep =
        before.origin !== origin
          ? []
          : [...keys].filter(
              (key) => eligible.has(key) || (scope === before.scope && !before.eligible.has(key)),
            );
      if (keep.length !== keys.size) setSelection(keep, [...eligible.values()], selectedEmailSnapshots);
    }
    return () => {
      if (current === next) current = undefined;
    };
  }, [scope, origin, explorer, eligible, ordered, store]);
  return eligible;
}

export function listCount(t, shown, loaded, total, unread) {
  const number = (n) => n.toLocaleString();
  const head = unread ? t('list.unread', { shown: number(shown) }) : t('common.emailCount', { count: shown });
  if (loaded < total) return head + ' · ' + deskText('{count} of {total} loaded', { count: loaded, total });
  return shown < loaded && !unread ? t('list.emails', { shown: number(shown), total: number(loaded) }) : head;
}

// Delete goes to the same mounted action as a click. The receiving action
// checks eligibility and opens the normal review, including the undo policy.
export function useDeleteShortcut(surface, run) {
  useLayoutEffect(() => {
    const event = 'preview:delete-' + surface;
    const handle = () => run();
    window.addEventListener(event, handle);
    return () => window.removeEventListener(event, handle);
  }, [surface, run]);
}
