// @vitest-environment jsdom

// Not spam: offered over mail in a spam folder only, one click in every bar,
// and it moves just the spam messages back to the Inbox.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { create } from 'zustand';

const mocks = vi.hoisted(() => ({ config: null }));

vi.mock('../../hooks/useQuickActionConfiguration', () => ({
  useQuickActionConfiguration: () => ({ config: mocks.config, scope: null }),
}));
vi.mock('../QuickActions', () => ({
  QuickActions: ({ config, descriptors = [] }) => {
    const byId = new Map(descriptors.map(item => [item.id, item]));
    return <div data-testid="bar">{config.entries.map(entry => byId.get(entry.id))
      .filter(item => item && !item.hidden)
      .map(item => <button key={item.id} data-testid="bar-action" data-action={item.action} disabled={item.disabled}
        onClick={event => { void item.onActivate(event); }}>{item.label}</button>)}</div>;
  },
}));
vi.mock('../email/MessageStateIcon', () => ({ useBackupScan: () => null, isBackedUp: () => false }));
vi.mock('../../i18n/index.js', () => ({ t: key => key, useT: () => key => key, tErr: e => String(e), getLocale: () => 'en' }));
vi.mock('../../services/cacheManager', () => ({ getAccountCacheMailboxes: () => [] }));
vi.mock('../../services/workflows/messageMutations', () => ({ reloadListInView: vi.fn(), setDeleteUndo: vi.fn(), putBackOnServer: vi.fn() }));

const mailStore = create(() => ({}));
vi.mock('../../stores/mailStore', () => ({
  useMailStore: Object.assign(selector => mailStore(selector), {
    getState: () => mailStore.getState(),
    setState: patch => mailStore.setState(patch),
  }),
}));

const { rowFacts, selectionFacts, readerFacts } = await import('../../utils/quickActionFacts');
const { withNotSpam } = await import('../../utils/quickActions');
const { RowQuickActions } = await import('../RowQuickActions');
const { SelectionActionBarView } = await import('../SelectionActionBar');
const { EmailActionBar } = await import('../email/EmailActionBar');

const moveEmails = vi.fn(async () => {});
const mail = (uid, mailbox, extra = {}) => ({
  uid, _accountId: 'a', _mailbox: mailbox, source: 'server', flags: [], date: '2026-01-01',
  from: { address: 's@example.test' }, subject: 's', ...extra,
});
const config = (mode, actions = ['archive', 'spam']) => ({ mode, entries: actions.map(action => ({ id: action, action })), favoriteId: 'archive', palette: 'semantic' });
const actionsOf = () => screen.queryAllByTestId('bar-action').map(node => node.dataset.action);

beforeEach(() => {
  moveEmails.mockClear();
  mocks.config = config('radial');
  mailStore.setState({
    activeAccountId: 'a', activeMailbox: 'UNIFIED', unifiedInbox: true, accounts: [{ id: 'a' }, { id: 'b' }],
    mailboxes: [], accountMailboxes: { b: [{ path: 'Unwanted', specialUse: '\\Junk' }] },
    archivedEmailIds: new Set(), localFolders: {}, selectedEmailIds: new Set(), moveEmails, error: null,
  }, true);
});
afterEach(cleanup);

describe('which targets are in spam', () => {
  const state = () => mailStore.getState();

  it('takes the folder marked \\Junk of each message\'s own account, or one named like it', () => {
    const rows = [mail(1, 'Unwanted', { _accountId: 'b' }), mail(2, 'INBOX.Spam'), mail(3, 'INBOX')];
    expect(rowFacts(rows, state()).spamKeys).toEqual(['b:Unwanted:1', 'a:INBOX.Spam:2']);
  });

  it('leaves out what no server move can reach', () => {
    mailStore.setState({ localFolders: { a: [{ name: 'Spam', dir: 'Spam' }] } });
    expect(rowFacts([mail(1, 'Spam')], state()).inSpam).toBe(false);
    expect(rowFacts([mail(2, 'Junk', { source: 'local-only' })], state()).inSpam).toBe(false);
  });

  it('asks every ticked message of a selection', () => {
    const rows = [mail(1, 'Junk'), mail(2, 'INBOX')];
    const facts = keys => selectionFacts(new Set(keys), rows.filter(r => keys.includes(`a:${r._mailbox}:${r.uid}`)), rows, new Set(), state());
    expect(facts(['a:Junk:1']).spamKeys).toEqual(['a:Junk:1']);
    expect(facts(['a:Junk:1', 'a:INBOX:2']).inSpam).toBe(false);
  });

  it('reads the open message', () => {
    expect(readerFacts(mail(1, 'Junk'), state(), {}).inSpam).toBe(true);
    expect(readerFacts(mail(1, 'Junk'), state(), { isLocalOnly: true }).inSpam).toBe(false);
  });

  it('leads the list with Not spam and drops Move to Junk', () => {
    expect(withNotSpam(config('inline'), true).entries.map(e => e.action)).toEqual(['notSpam', 'archive']);
    expect(withNotSpam(config('inline'), false).entries.map(e => e.action)).toEqual(['archive', 'spam']);
  });
});

describe('the row', () => {
  it('offers one click beside a wheel and moves only the spam members of a thread', () => {
    render(<RowQuickActions emails={[mail(1, 'Junk'), mail(2, 'INBOX')]} actions={{}} />);
    fireEvent.click(screen.getByTestId('not-spam-button'));
    expect(moveEmails).toHaveBeenCalledWith(['a:Junk:1'], 'INBOX');
    expect(actionsOf()).not.toContain('spam');
  });

  it('shows no second button when the bar is inline', () => {
    mocks.config = config('inline');
    render(<RowQuickActions emails={[mail(1, 'Junk')]} actions={{}} />);
    expect(screen.queryByTestId('not-spam-button')).toBeNull();
    expect(actionsOf()[0]).toBe('notSpam');
  });

  it('offers nothing outside spam', () => {
    render(<RowQuickActions emails={[mail(1, 'INBOX')]} actions={{}} />);
    expect(screen.queryByTestId('not-spam-button')).toBeNull();
    expect(actionsOf()).not.toContain('notSpam');
  });

  it('says when the move failed', async () => {
    moveEmails.mockRejectedValueOnce(new Error('refused'));
    render(<RowQuickActions emails={[mail(1, 'Junk')]} actions={{}} />);
    fireEvent.click(screen.getByTestId('not-spam-button'));
    await vi.waitFor(() => expect(mailStore.getState().error).toBe('list.moveFailed'));
  });
});

describe('the reader and the selection bar', () => {
  it('moves the open message back', () => {
    mocks.config = config('inline', ['reply', 'spam']);
    render(<EmailActionBar email={mail(1, 'Junk')} onReply={() => {}} />);
    expect(actionsOf()).toEqual(['notSpam', 'reply']);
    fireEvent.click(screen.getAllByTestId('bar-action')[0]);
    expect(moveEmails).toHaveBeenCalledWith(['a:Junk:1'], 'INBOX');
  });

  it('offers it at one click over a selection in menu mode', () => {
    const onAction = vi.fn();
    render(<SelectionActionBarView rows={[mail(1, 'Junk')]} config={config('menu')} onAction={onAction} onClear={() => {}} />);
    fireEvent.click(screen.getByTestId('not-spam-button'));
    expect(onAction.mock.calls[0][0].action).toBe('notSpam');
  });
});
