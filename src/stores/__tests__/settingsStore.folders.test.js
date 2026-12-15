import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => new Map());
vi.mock('../safeStorage', () => ({ safeStorage: {
  getItem: key => storage.get(key) || null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
} }));
const { useSettingsStore, _mergePersistedSettings } = await import('../settingsStore');

const get = () => useSettingsStore.getState();
beforeEach(() => get().resetSettings());

describe('folded accounts', () => {
  it('toggleAccountFolded round trip: outside the tree every block starts folded, so an unfold is stored', () => {
    get().toggleAccountFolded('a');
    expect(get().foldedAccounts).toEqual({ a: false });
    get().toggleAccountFolded('__unified');
    expect(get().foldedAccounts).toEqual({ a: false, __unified: false });
    get().toggleAccountFolded('a');
    expect(get().foldedAccounts).toEqual({ __unified: false, a: true });
  });

  it('setAllFolded folds every id, groups too', () => {
    get().setAllFolded(['a', 'b', '__unified', '__group:Work'], true);
    expect(get().foldedAccounts).toEqual({ a: true, b: true, __unified: true, '__group:Work': true });
    get().setAllFolded(['a', 'b', '__unified', '__group:Work'], false);
    expect(get().foldedAccounts).toEqual({ a: false, b: false, __unified: false, '__group:Work': false });
  });

  it('judges the fold in the mode the sidebar draws: a switcher has no tree', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'tree' });
    get().toggleAccountFolded('__unified');
    expect(get().foldedAccounts).toEqual({ __unified: false });
  });
});

describe('pinned folders', () => {
  it('togglePinnedFolder adds and removes', () => {
    get().togglePinnedFolder('a', 'Clients');
    get().togglePinnedFolder('a', 'Sent');
    expect(get().pinnedFolders).toEqual({ a: ['Clients', 'Sent'] });
    get().togglePinnedFolder('a', 'Clients');
    expect(get().pinnedFolders).toEqual({ a: ['Sent'] });
    get().togglePinnedFolder('a', 'Sent');
    expect(get().pinnedFolders).toEqual({});
  });

  it('prunes pins to existing paths', () => {
    get().togglePinnedFolder('a', 'Clients');
    get().togglePinnedFolder('a', 'Renamed');
    get().prunePinnedFolders('a', ['INBOX', 'Clients']);
    expect(get().pinnedFolders).toEqual({ a: ['Clients'] });
    const before = get().pinnedFolders;
    get().prunePinnedFolders('a', ['INBOX', 'Clients']);
    expect(get().pinnedFolders).toBe(before);
    get().prunePinnedFolders('a', ['INBOX']);
    expect(get().pinnedFolders).toEqual({});
  });
});

describe('merge', () => {
  it('merge drops malformed foldedAccounts/pinnedFolders/icons', () => {
    const merged = _mergePersistedSettings({
      foldedAccounts: { a: true, b: 'yes', '': true },
      pinnedFolders: { a: ['Clients', 7, 'Clients', ''], b: 'nope', c: [] },
      accountGroupIcons: { Work: '🏢', bad: 'not an emoji at all', long: '👩‍👩‍👧‍👦👩‍👩‍👧‍👦', other: 5 },
      accountGroupList: ['Work', 'work', '', 7, 'Home'],
    }, {});
    expect(merged.foldedAccounts).toEqual({ a: true });
    expect(merged.pinnedFolders).toEqual({ a: ['Clients'] });
    expect(merged.accountGroupIcons).toEqual({ work: '🏢' });
    expect(merged.accountGroupList).toEqual(['Work', 'Home']);
    for (const bad of [42, null, [], 'x']) {
      const m = _mergePersistedSettings({ foldedAccounts: bad, pinnedFolders: bad, accountGroupIcons: bad, accountGroupList: bad }, {});
      expect(m.foldedAccounts).toEqual({});
      expect(m.pinnedFolders).toEqual({});
      expect(m.accountGroupIcons).toEqual({});
      expect(m.accountGroupList).toEqual([]);
    }
  });

  it('keeps the new folder modes through a merge with both account styles', () => {
    for (const sidebarFolders of ['pinned', 'smart', 'tabs']) {
      expect(_mergePersistedSettings({ sidebarFolders, sidebarAccounts: 'switcher' }, {}).sidebarFolders).toBe(sidebarFolders);
      expect(_mergePersistedSettings({ sidebarFolders, sidebarAccounts: 'list' }, {}).sidebarFolders).toBe(sidebarFolders);
    }
    expect(_mergePersistedSettings({ sidebarFolders: 'nested', sidebarAccounts: 'switcher' }, {}).sidebarFolders).toBe('separate');
  });
});

describe('group list', () => {
  it('createAccountGroup persists empty group', () => {
    expect(get().createAccountGroup('  Work  ')).toBe('ok');
    expect(get().accountGroupList).toEqual(['Work']);
    expect(get().createAccountGroup('work')).toBe('exists');
    expect(get().createAccountGroup('   ')).toBe('invalid');
    expect(get().accountGroupList).toEqual(['Work']);
  });

  it('createAccountGroup says when the hundred groups are all taken', () => {
    useSettingsStore.setState({ accountGroupList: Array.from({ length: 100 }, (_, i) => `G${i}`) });
    expect(get().createAccountGroup('One more')).toBe('limit');
    expect(get().accountGroupList).toHaveLength(100);
  });

  it('setAccountGroup registers the group', () => {
    get().setAccountGroup('a', 'Clients');
    expect(get().accountGroupList).toEqual(['Clients']);
    get().setAccountGroup('a', null);
    expect(get().accountGroupList).toEqual(['Clients']);
  });

  it('rejects rename collision', () => {
    useSettingsStore.setState({ accountGroups: { a: 'Job', b: 'Home' }, accountGroupList: ['Job', 'Home'] });
    const before = get();
    expect(get().renameAccountGroup('Home', 'job')).toBe('exists');
    expect(get().accountGroups).toBe(before.accountGroups);
    expect(get().accountGroupList).toBe(before.accountGroupList);
    expect(get().renameAccountGroup('Home', '   ')).toBe('invalid');
    expect(get().renameAccountGroup('Nope', 'Other')).toBe('invalid');
    expect(get().accountGroups).toEqual({ a: 'Job', b: 'Home' });
  });

  it('rename rewrites members, color, icon, collapsed', () => {
    useSettingsStore.setState({
      accountGroups: { a: 'Home', b: 'home', c: 'Job' },
      accountGroupList: ['Home', 'Job'],
      accountGroupColors: { home: '#112233', job: '#445566' },
      accountGroupIcons: { home: '🏠' },
      collapsedAccountGroups: { Home: true },
    });
    expect(get().renameAccountGroup('Home', 'Family')).toBe('ok');
    const s = get();
    expect(s.accountGroups).toEqual({ a: 'Family', b: 'Family', c: 'Job' });
    expect(s.accountGroupList).toEqual(['Family', 'Job']);
    expect(s.accountGroupColors).toEqual({ family: '#112233', job: '#445566' });
    expect(s.accountGroupIcons).toEqual({ family: '🏠' });
    expect(s.collapsedAccountGroups).toEqual({ Family: true });
  });

  it('rename allows a case-only change', () => {
    useSettingsStore.setState({ accountGroups: { a: 'home' }, accountGroupList: ['home'] });
    expect(get().renameAccountGroup('home', 'Home')).toBe('ok');
    expect(get().accountGroups).toEqual({ a: 'Home' });
    expect(get().accountGroupList).toEqual(['Home']);
  });

  it('deleteAccountGroup unassigns members and clears meta', () => {
    useSettingsStore.setState({
      accountGroups: { a: 'Home', b: 'Job' },
      accountGroupList: ['Home', 'Job'],
      accountGroupColors: { home: '#112233', job: '#445566' },
      accountGroupIcons: { home: '🏠', job: '💼' },
      collapsedAccountGroups: { Home: true, Job: true },
    });
    get().deleteAccountGroup('Home');
    const s = get();
    expect(s.accountGroups).toEqual({ b: 'Job' });
    expect(s.accountGroupList).toEqual(['Job']);
    expect(s.accountGroupColors).toEqual({ job: '#445566' });
    expect(s.accountGroupIcons).toEqual({ job: '💼' });
    expect(s.collapsedAccountGroups).toEqual({ Job: true });
  });

  it('setAccountGroupIcon sets and clears', () => {
    get().setAccountGroupIcon('Work', '🏢');
    expect(get().accountGroupIcons).toEqual({ work: '🏢' });
    get().setAccountGroupIcon('Work', 'not an emoji at all');
    expect(get().accountGroupIcons).toEqual({ work: '🏢' });
    get().setAccountGroupIcon('Work', null);
    expect(get().accountGroupIcons).toEqual({});
  });

  it('resetSettings clears the new keys', () => {
    get().toggleAccountFolded('a');
    get().togglePinnedFolder('a', 'X');
    get().createAccountGroup('G');
    get().setAccountGroupIcon('G', '🏢');
    get().resetSettings();
    expect(get().foldedAccounts).toEqual({});
    expect(get().pinnedFolders).toEqual({});
    expect(get().accountGroupList).toEqual([]);
    expect(get().accountGroupIcons).toEqual({});
  });
});
