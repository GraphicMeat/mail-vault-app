import { formatCount } from '../../utils/formatCount';
import { deskText } from './translate.js';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { publishVisibleMail } from '../../utils/visibleMail';
export { listScope } from '../../utils/visibleMail';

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

export function useShownMail({ shown, rows, origin, scope, explorer, keyOf, store, settling = false }) {
  const previous = useRef();
  const eligible = useMemo(() => new Map(shown.map((m) => [keyOf(m), m])), [shown, keyOf]);
  const ordered = useMemo(
    () => (rows ? orderedMail(eligible, rows, keyOf) : [...eligible.values()]),
    [eligible, rows, keyOf],
  );
  useLayoutEffect(() => {
    const before = previous.current;
    const next = { ordered, eligible, scope, explorer, origin };
    const release = publishVisibleMail(next);
    // A reload can dip the rows mid-load: prune against the settled list.
    if (settling && before?.origin === origin && before.scope === scope) return release;
    previous.current = next;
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
    return release;
  }, [scope, origin, explorer, eligible, ordered, store, settling]);
  return eligible;
}

export function listCount(translate, shown, loaded, total, unread) {
  const number = formatCount;
  const head = unread ? translate('list.unread', { shown: number(shown) }) : translate('common.emailCount', { count: shown });
  if (loaded < total) {
    const part = deskText('{count} of {total} loaded', { count: loaded, total });
    return shown === loaded && !unread ? part : head + ' · ' + part;
  }
  return shown < loaded && !unread ? translate('list.emails', { shown: number(shown), total: number(loaded) }) : head;
}

// Delete goes to the same mounted action as a click. The receiving action
// checks eligibility and opens the normal review, including the undo policy.
// A mounted surface owns the key: it consumes the event whether it acts or
// declines, so a declined Delete does nothing. The app's raw delete command
// runs only when no surface is mounted.
export function useDeleteShortcut(surface, run) {
  useLayoutEffect(() => {
    const event = 'mail:delete-' + surface;
    const handle = (event) => {
      event.preventDefault();
      if (!run(event)) event.detail?.onCancel?.();
    };
    window.addEventListener(event, handle);
    return () => window.removeEventListener(event, handle);
  }, [surface, run]);
}
