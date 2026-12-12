import { useKeepStore } from '../../stores/keepStore';
import { useMailStore } from '../../stores/mailStore';
import { rowIdentity } from '../../stores/slices/unifiedHelpers';
import { threadRowMembers } from '../../utils/emailParser';
import { keepId } from '../../shared/keep';

const idOf = (email, state) => {
  const identity = email ? rowIdentity(email, state) : null;
  return identity ? keepId(identity) : null;
};
const newest = emails => emails.reduce((a, b) => (!a || new Date(b.date) > new Date(a.date) ? b : a), null);
const sender = email => ({ name: email?.from?.name || '', address: email?.from?.address || '' });

/**
 * The bookmark ("Keep") for a reader: `{ kept, toggle, available }`.
 *
 * - `email` alone: that one message.
 * - `thread` alone (the thread header): the whole thread, anchored on its newest message in the
 *   folder (never your own reply merged in from Sent); kept when any of its messages is.
 * - both (a message's own action in a thread): the whole thread, anchored on that message, so the
 *   bubble reopens the thread on it; kept when that message is the anchor.
 *
 * A thread is one kept item under its own subject and the correspondent's name: keeping another of
 * its messages moves the anchor, un-keeping takes the thread out.
 */
export function useKeepToggle({ email = null, thread = null }) {
  const members = thread?.emails?.length ? thread.emails : (email ? [email] : []);
  // A string, so an unchanged thread is an unchanged selection.
  const memberKey = useMailStore(state => members.map(e => idOf(e, state) ?? '').join('\n'));
  const memberIds = memberKey ? memberKey.split('\n').filter(Boolean) : [];
  const anchor = email || (thread ? newest(threadRowMembers(thread.emails || [])) : null);
  const anchorId = useMailStore(state => idOf(anchor, state));
  const kept = useKeepStore(s => s.items.some(item => {
    const id = keepId(item);
    return email ? id === anchorId : memberIds.includes(id);
  }));
  const toggle = () => {
    const store = useKeepStore.getState();
    if (kept) { store.removeAll(memberIds); return; }
    const identity = rowIdentity(anchor, useMailStore.getState());
    if (!identity) return;
    // A thread stacks under the person it is with: its newest message in the folder.
    const correspondent = thread ? newest(threadRowMembers(thread.emails || [])) || anchor : anchor;
    store.keepThread({
      ...identity,
      messageId: anchor.messageId ?? anchor.message_id ?? null,
      subject: (thread ? thread.subject || anchor.subject : anchor.subject) || '',
      sender: sender(correspondent),
    }, memberIds);
  };
  return { kept, toggle, available: anchorId !== null };
}
