// @vitest-environment jsdom
// What each kind of row is, for the place the list keeps while mail arrives (useAnchoredVirtualizer).
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { emailKey } from '../../../stores/slices/unifiedHelpers';
import { useSenderVirtualizer } from '../useSenderVirtualizer';
import { useMailRowsVirtualizer } from '../useMailRowsVirtualizer';

let box;
beforeEach(() => { box = document.createElement('div'); let top = 0;
  Object.defineProperty(box, 'scrollTop', { get: () => top, set: (v) => { top = Math.max(0, v); } }); });
afterEach(cleanup);

const mail = (uid, mailbox = 'INBOX') => ({ uid, _accountId: 'a', _mailbox: mailbox });
const at = (virtualizer, index) => { virtualizer.getTotalSize(); return virtualizer.measurementsCache[index].end - box.scrollTop; };

/** Senders from the top down: [name, day of its newest mail, the mail unfolded under it]. */
const senders = (...groups) => groups.flatMap(([senderEmail, day, emails]) => {
  const sender = { senderEmail, lastDate: new Date(2026, 0, day) };
  const topic = { topicId: 't', lastDate: sender.lastDate };
  return [{ type: 'sender', sender }, ...(emails ? [{ type: 'topic', sender, topic, topicKey: `${senderEmail}-t` },
    ...emails.map((email) => ({ type: 'sender-email', email, sender, topic }))] : [])];
});
const bySender = (items) => {
  const view = renderHook(({ senderFlatItems }) => useSenderVirtualizer({ scope: 's', senderFlatItems, ariaRows: false,
    scrollContainerRef: { current: box }, isExplorer: false, emailListGrouping: 'sender' }).senderVirtualizer, { initialProps: { senderFlatItems: items } });
  return { list: () => view.result.current, show: (next) => view.rerender({ senderFlatItems: next }) };
};
const others = (n) => Array.from({ length: n }, (_, i) => [`o${i}`, 20 - i]);

it('stays by the mail being read when its sender writes again and moves to the top', () => {
  const open = [mail(1), mail(2), mail(3)];
  const { list, show } = bySender(senders(...others(8), ['read', 5, open]));
  box.scrollTop = 8 * 56 + 56 + 52 + 10; // inside mail 1
  const before = at(list(), 10);
  show(senders(['read', 25, [...open, mail(4)]], ...others(8)));
  expect(at(list(), 2)).toBe(before);
});

it('does not follow a folded sender that writes again, but stays by the one under it', () => {
  const { list, show } = bySender(senders(...others(10)));
  box.scrollTop = 5 * 56 + 10;
  const before = at(list(), 6);
  show(senders(['o5', 25], ...others(10).filter(([name]) => name !== 'o5')));
  expect(at(list(), 6)).toBe(before);
  expect(box.scrollTop).toBe(5 * 56 + 10);
});

it('tells two mails of one sender apart that share a uid in two folders', () => {
  const open = [mail(5, 'Kunden'), ...Array.from({ length: 6 }, (_, i) => mail(50 + i)), mail(5, 'Kunden/A')];
  const { list, show } = bySender(senders(['read', 5, open]));
  box.scrollTop = 56 + 52 + 10; // inside the first of the two
  const before = at(list(), 2);
  show(senders(['new', 25], ['read', 5, open]));
  expect(at(list(), 3)).toBe(before);
});

it('stays by the message being read in an unfolded conversation that got a reply', () => {
  const rowKeyOf = (r) => emailKey(r.type === 'thread' ? r.thread.lastEmail : r.email);
  const thread = (emails) => [{ type: 'thread', thread: { threadId: 't', emails, lastEmail: emails.at(-1) } },
    ...emails.map((email) => ({ type: 'thread-member', threadId: 't', email }))];
  const monthHeaders = new Set();
  const flat = Array.from({ length: 8 }, (_, i) => ({ type: 'email', email: mail(100 + i) }));
  const view = renderHook(({ threadedDisplay }) => useMailRowsVirtualizer({ scope: 's', threadedDisplay, rowKeyOf, scrollContainerRef: { current: box },
    enabled: true, rowHeight: 50, headerHeight: 26, monthHeaders, tipBandPx: () => 0 }).virtualizer,
  { initialProps: { threadedDisplay: [...flat, ...thread([mail(1), mail(2)])] } });
  box.scrollTop = 9 * 50 + 10; // inside message 1
  const before = at(view.result.current, 9);
  view.rerender({ threadedDisplay: [...thread([mail(1), mail(2), mail(3)]), ...flat] });
  expect(at(view.result.current, 1)).toBe(before);
});

// React keeps a row, its open menu and its focus by this key.
it('gives two mails that share a uid in two folders a key each, by date and by sender', () => {
  const pair = [mail(5, 'Kunden'), mail(5, 'Kunden/A')];
  const { list } = bySender([...senders(['read', 5, pair]), { type: 'email-body', email: pair[0] }, { type: 'email-body', email: pair[1] }]);
  const keysOf = (virtualizer, n) => Array.from({ length: n }, (_, i) => virtualizer.options.getItemKey(i));
  expect(new Set(keysOf(list(), 6)).size).toBe(6);

  const monthHeaders = new Set();
  const threadedDisplay = pair.map((email) => ({ type: 'email', email }));
  const { result } = renderHook(() => useMailRowsVirtualizer({ scope: 's', threadedDisplay, rowKeyOf: (r) => emailKey(r.email),
    scrollContainerRef: { current: box }, enabled: true, rowHeight: 50, headerHeight: 26, monthHeaders, tipBandPx: () => 0 }));
  expect(new Set([0, 1].map(result.current.getChronoItemKey)).size).toBe(2);
});
