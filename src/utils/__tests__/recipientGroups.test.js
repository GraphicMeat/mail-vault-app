import { describe, expect, it } from 'vitest';
import { groupByRecipient, recipientOf } from '../recipientGroups.js';

const mail = (uid, fields) => ({ type: 'email', email: { uid, ...fields } });

describe('recipientOf', () => {
  it('is the address the view asks for, wherever it stands in To, Cc or Bcc', () => {
    const email = { to: [{ address: 'ann@else.test' }], cc: [{ address: 'Shop@Mine.test' }] };
    expect(recipientOf(email, '@mine.test')).toBe('shop@mine.test');
    expect(recipientOf({ to: [], bcc: [{ address: 'shop@mine.test' }] }, '@MINE.test')).toBe('shop@mine.test');
  });
  it('matches a name, as the search does', () => {
    expect(recipientOf({ to: [{ name: 'Tom Lee', address: 'tl@x.test' }] }, 'tom lee')).toBe('tl@x.test');
  });
  it('is an address in any of several domains, and a comma inside a name is no list', () => {
    const email = { to: [{ address: 'ann@else.test' }, { name: 'Doe, John', address: 'jd@other.test' }] };
    expect(recipientOf(email, '@mine.test, @Other.test;')).toBe('jd@other.test');
    expect(recipientOf(email, 'Doe, John')).toBe('jd@other.test');
    expect(recipientOf(email, ' , ')).toBe('ann@else.test');
  });
  it('is the first To address with no recipient asked for, and nothing without one', () => {
    expect(recipientOf({ to: [{ address: 'a@x.test' }, { address: 'b@x.test' }] })).toBe('a@x.test');
    expect(recipientOf({ to: { address: 'a@x.test' } })).toBe('a@x.test');
    expect(recipientOf({})).toBe('');
    expect(recipientOf({ to: [{ address: 'ann@else.test' }] }, '@mine.test')).toBe('');
  });
});

describe('groupByRecipient', () => {
  it('keeps an unfolded thread together, under the address it was sent to', () => {
    const reply = { uid: 9, to: [{ address: 'ann@else.test' }] };
    const got = { uid: 1, to: [{ address: 'b@mine.test' }] };
    const thread = { type: 'thread', thread: { emails: [got, reply], lastEmail: reply } };
    const rows = [thread, { type: 'thread-member', email: reply }, mail(2, { to: [{ address: 'a@mine.test' }] })];
    const { rows: out, heads } = groupByRecipient(rows, { filter: '@mine.test' });
    expect(out).toEqual([rows[2], rows[0], rows[1]]);
    expect([...heads].map(([at, group]) => [at, group.address, group.rows.length])).toEqual([[0, 'a@mine.test', 1], [1, 'b@mine.test', 2]]);
  });
  it('sorts by the part before the @ first', () => {
    const rows = ['tom@a.test', 'bank@z.test', 'bank@b.test'].map((address, i) => mail(i, { to: [{ address }] }));
    expect([...groupByRecipient(rows).heads.values()].map(g => g.address)).toEqual(['bank@b.test', 'bank@z.test', 'tom@a.test']);
  });
});
