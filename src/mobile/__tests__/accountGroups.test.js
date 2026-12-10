import { describe, it, expect } from 'vitest';
import { groupedAccounts, readAccountGroups } from '../accountGroups.js';

const a = (id) => ({ id, email: `${id}@x.test` });

describe('groupedAccounts', () => {
  const prefs = {
    accountGroups: {
      list: [{ name: 'Work', color: '#aa3300', icon: '💼', collapsed: true }, { name: 'Home' }, { name: 'Empty' }],
      members: { b: 'home', c: 'Work', d: 'Work', x: 'Gone' },
    },
  };

  it('lays the accounts out like the desktop sidebar: ungrouped first, then the groups in order', () => {
    const got = groupedAccounts([a('a'), a('b'), a('c'), a('d')], prefs);
    expect(got.map((s) => [s.name, s.accounts.map((x) => x.id)])).toEqual([[null, ['a']], ['Work', ['c', 'd']], ['Home', ['b']]]);
    expect(got[1]).toMatchObject({ color: '#aa3300', icon: '💼', collapsed: true });
    expect(got[2]).toMatchObject({ color: null, icon: null, collapsed: false });
  });

  it('keeps empty groups on request and has no ungrouped section when every account is grouped', () => {
    const got = groupedAccounts([a('c')], prefs, { withEmpty: true });
    expect(got.map((s) => s.name)).toEqual(['Work', 'Home', 'Empty']);
  });

  it('reads anything else as no group', () => {
    for (const bad of [undefined, {}, { accountGroups: 7 }, { accountGroups: { list: 'x', members: [] } }]) {
      expect(readAccountGroups(bad)).toEqual({ list: [], members: {} });
      expect(groupedAccounts([a('a')], bad)).toEqual([{ name: null, accounts: [a('a')] }]);
    }
  });
});
