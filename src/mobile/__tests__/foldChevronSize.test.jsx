// @vitest-environment jsdom
// One fold chevron everywhere (components/sidebar/FoldGlyph.jsx): the Views heading's is the
// group row's and the account's, at one size per platform.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, cleanup } from '@testing-library/react';

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async () => ({})),
  listen: vi.fn(() => () => {}),
}));

const { SectionFold } = await import('../../components/sidebar/SectionFold.jsx');
const { FoldChevron } = await import('../../components/sidebar/AccountRows.jsx');
const { default: FolderDrawer } = await import('../FolderDrawer.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS } = await import('../prefs.js');

const accounts = [{ id: 'a1', email: 'me@x.test' }, { id: 'a2', email: 'work@x.test' }];
const groups = { list: [{ name: 'Work', color: '#ff0000' }], members: { a2: 'work' } };
const width = (el) => el?.querySelector('svg')?.getAttribute('width');

afterEach(cleanup);

describe('fold chevrons', () => {
  it('desktop: the Views heading draws the account and group fold chevron', () => {
    render(<div>
      <SectionFold data-testid="views" label="Views" folded={false} onToggle={() => {}} />
      <FoldChevron name="Work" folded={false} onToggle={() => {}} testId="group" />
    </div>);
    const views = document.querySelector('[data-testid="views"]');
    const group = document.querySelector('[data-testid="group"]');
    expect(width(views)).toBe(width(group));
  });

  describe('phone', () => {
    beforeEach(() => {
      useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, accountGroups: groups, sidebarFolders: 'tree', gravatarEnabled: false }, accounts, unread: {} });
    });
    it('the Views heading, a group and an account fold draw one chevron', () => {
      render(<FolderDrawer account={accounts[0]} accounts={accounts} folders={[]} activeFolder="INBOX" onSelect={() => {}} onSelectIn={() => {}}
        onClose={() => {}} onOpenGroup={() => {}} views={[{ id: 'v1', name: 'Starred', icon: 'star' }]} onView={() => {}} onEditViews={() => {}} />);
      const views = width(document.querySelector('[data-mv-views-fold]'));
      expect(views).toBeTruthy();
      expect(width(document.querySelector('[data-mv-group-fold="Work"]'))).toBe(views);
      expect(width(document.querySelector('[data-mv-drawer-account-fold="a1"]'))).toBe(views);
    });
  });
});
