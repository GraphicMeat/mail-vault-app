// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { senderItemMail, useShiftSelect } from '../useShiftSelect';

const mail = (uid) => ({ uid });
const topic = (...uids) => ({ emails: uids.map(mail) });
const a = { topics: [topic(1, 2, 3), topic(4)] };
const b = { topics: [topic(5, 6)] };
const c = { topics: [topic(7)] };
// Sender a and its first topic are unfolded, the rest is folded.
const items = [
  { type: 'sender', sender: a },
  { type: 'topic', topic: a.topics[0], sender: a },
  ...a.topics[0].emails.map((email) => ({ type: 'sender-email', email })),
  { type: 'topic', topic: a.topics[1], sender: a },
  { type: 'sender', sender: b },
  { type: 'sender', sender: c },
];

function pick(from, to) {
  const select = vi.fn();
  const { result } = renderHook(() => useShiftSelect({
    rows: items, rowKey: String, membersOf: senderItemMail(items), selKey: (m) => m.uid,
    selected: new Set([99]), current: null, select,
  }));
  result.current.mark(from);
  result.current.range(to);
  return select.mock.calls[0][0].map((m) => m.uid);
}

it('a range in the list grouped by sender takes only the mail between its ends', () => {
  expect(pick(2, 3)).toEqual([1, 2]);
  expect(pick(3, 5)).toEqual([2, 3, 4]);
  // Upward, past a folded topic: a folded group stands for all its mail.
  expect(pick(6, 4)).toEqual([3, 4, 5, 6]);
});

it('an unfolded group at either end counts whole', () => {
  expect(pick(4, 1)).toEqual([1, 2, 3]);
  expect(pick(1, 6)).toEqual([1, 2, 3, 4, 5, 6]);
});
