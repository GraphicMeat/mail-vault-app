// @vitest-environment jsdom

// The real QuickActions with the shipped defaults: over a Junk message every
// bar shows Not spam without opening a menu first.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { create } from 'zustand';

vi.mock('../../hooks/useQuickActionConfiguration', async () => {
  const { DEFAULT_QUICK_ACTIONS } = await vi.importActual('../../utils/quickActions');
  return { useQuickActionConfiguration: surface => ({ config: DEFAULT_QUICK_ACTIONS.defaults[surface], scope: null }) };
});
vi.mock('../email/MessageStateIcon', () => ({ useBackupScan: () => null, isBackedUp: () => false }));
vi.mock('../../services/cacheManager', () => ({ getAccountCacheMailboxes: () => [] }));
vi.mock('../../services/workflows/messageMutations', () => ({ reloadListInView: vi.fn(), setDeleteUndo: vi.fn(), putBackOnServer: vi.fn() }));
const mailStore = create(() => ({}));
vi.mock('../../stores/mailStore', () => ({
  useMailStore: Object.assign(selector => mailStore(selector), {
    getState: () => mailStore.getState(),
    setState: patch => mailStore.setState(patch),
  }),
}));

const { DEFAULT_QUICK_ACTIONS } = await import('../../utils/quickActions');
const { RowQuickActions } = await import('../RowQuickActions');
const { SelectionActionBarView } = await import('../SelectionActionBar');
const { EmailActionBar } = await import('../email/EmailActionBar');

const junk = {
  uid: 1, _accountId: 'a', _mailbox: 'Junk', source: 'server', flags: [], date: '2026-01-01',
  from: { address: 's@example.test' }, subject: 's',
};
const shown = () => screen.getAllByRole('button', { name: 'Not spam' });

beforeEach(() => mailStore.setState({
  activeAccountId: 'a', activeMailbox: 'Junk', accounts: [{ id: 'a' }], mailboxes: [],
  archivedEmailIds: new Set(), localFolders: {}, selectedEmailIds: new Set(),
}, true));
afterEach(cleanup);

describe('Not spam with the default bars', () => {
  it('is on the row', () => {
    render(<RowQuickActions emails={[junk]} actions={{}} />);
    expect(shown()).toHaveLength(1);
  });

  it('is in the reader bar', () => {
    render(<EmailActionBar email={junk} onReply={() => {}} onArchive={() => {}} />);
    expect(shown()).toHaveLength(1);
  });

  it('is in the selection bar', () => {
    render(<SelectionActionBarView rows={[junk]} config={DEFAULT_QUICK_ACTIONS.defaults.selection} onAction={() => {}} onClear={() => {}} />);
    expect(shown()).toHaveLength(1);
  });
});
