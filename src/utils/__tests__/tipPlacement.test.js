// Where a daily tip sits in the list: among the real rows at the time it was
// delivered, newest first, as a row of mail would. It is attached to the first
// top-level row not newer than it (never between a conversation and its
// unfolded replies), so the list's own rows keep their indices.
import { describe, expect, it } from 'vitest';
import { placeTips } from '../tipPlacement';

const H = 3600e3;
const NOW = Date.UTC(2026, 11, 10, 12);
const email = (uid, hoursAgo) => ({ type: 'email', email: { uid, date: new Date(NOW - hoursAgo * H).toISOString() } });
const thread = (id, hoursAgo) => ({ type: 'thread', thread: { threadId: id, lastDate: new Date(NOW - hoursAgo * H), lastEmail: { date: new Date(NOW - hoursAgo * H).toISOString() } } });
const member = (uid, hoursAgo) => ({ type: 'thread-member', threadId: 't', email: { uid, date: new Date(NOW - hoursAgo * H).toISOString() } });
const tip = (n, hoursAgo) => ({ id: `tip:${n}`, kind: 'tip', atMs: NOW - hoursAgo * H, seen: false });
const ids = (list) => list.map((row) => row.id);

describe('placeTips', () => {
  it('puts a tip before the first row not newer than it', () => {
    const items = [email(1, 1), email(2, 3), email(3, 5)];
    const { byIndex, tail } = placeTips(items, [tip(2, 4)], { complete: true });
    expect([...byIndex.keys()]).toEqual([2]);
    expect(ids(byIndex.get(2))).toEqual(['tip:2']);
    expect(tail).toEqual([]);
  });

  it('a tip newer than every row goes on top; several at one row are newest first', () => {
    const items = [email(1, 3), email(2, 5)];
    const { byIndex } = placeTips(items, [tip(1, 2), tip(2, 1), tip(3, 4)], { complete: true });
    expect(ids(byIndex.get(0))).toEqual(['tip:2', 'tip:1']);
    expect(ids(byIndex.get(1))).toEqual(['tip:3']);
  });

  it('never sits between a conversation and its unfolded replies', () => {
    const items = [thread('t', 1), member(10, 6), member(11, 8), email(2, 7)];
    const { byIndex } = placeTips(items, [tip(1, 5)], { complete: true });
    expect([...byIndex.keys()]).toEqual([3]);
  });

  it('a tip older than every loaded row follows the list once it is all loaded, and waits while more can load', () => {
    const items = [email(1, 1), email(2, 2)];
    expect(ids(placeTips(items, [tip(1, 9)], { complete: true }).tail)).toEqual(['tip:1']);
    const partial = placeTips(items, [tip(1, 9)], { complete: false });
    expect(partial.tail).toEqual([]);
    expect(partial.byIndex.size).toBe(0);
  });

  it('a row of the same moment as the tip comes after it', () => {
    const items = [email(1, 2)];
    expect([...placeTips(items, [tip(1, 2)], { complete: true }).byIndex.keys()]).toEqual([0]);
  });
});
