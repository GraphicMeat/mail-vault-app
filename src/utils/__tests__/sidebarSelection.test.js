// The one selection rule the desktop sidebar and the phone drawer share (utils/sidebarSelection.js).
import { describe, it, expect } from 'vitest';
import { sidebarSelection, folderMarked, showAllInboxesRow, sectionAccounts, launchTarget } from '../sidebarSelection.js';

describe('sidebarSelection', () => {
  it('an account folder marks the account and the folder, nothing unified', () => {
    expect(sidebarSelection({ accountId: 'a1', mailbox: 'INBOX' }))
      .toEqual({ allInboxes: false, group: null, accountId: 'a1', folder: 'INBOX', view: null });
  });

  it('All Inboxes marks its row only', () => {
    const s = sidebarSelection({ unified: true, accountId: 'a1', mailbox: 'INBOX' });
    expect(s.allInboxes).toBe(true);
    expect(s.group).toBeNull();
    expect(s.accountId).toBeNull();
    expect(folderMarked(s, 'a1', 'INBOX')).toBe(false);
  });

  it('a group inbox marks the group, not All Inboxes', () => {
    const s = sidebarSelection({ unified: true, group: 'Personal', accountId: 'a1' });
    expect(s).toMatchObject({ allInboxes: false, group: 'Personal', accountId: null });
  });

  it('an open view marks the view only', () => {
    const s = sidebarSelection({ unified: true, group: 'Work', accountId: 'a1', mailbox: 'INBOX', viewId: 'v1' });
    expect(s).toEqual({ allInboxes: false, group: null, accountId: null, folder: null, view: 'v1' });
    expect(sidebarSelection({ accountId: 'a1', mailbox: 'INBOX', viewId: 'v1' }).accountId).toBeNull();
  });

  it('a full page over the mail marks nothing', () => {
    expect(sidebarSelection({ accountId: 'a1', mailbox: 'INBOX', viewId: 'v1', mailHidden: true }))
      .toEqual({ allInboxes: false, group: null, accountId: null, folder: null, view: null });
  });

  it('a folder is marked only under its own account', () => {
    const s = sidebarSelection({ accountId: 'a1', mailbox: 'INBOX' });
    expect(folderMarked(s, 'a1', 'INBOX')).toBe(true);
    expect(folderMarked(s, 'a2', 'INBOX')).toBe(false);
    expect(folderMarked(s, 'a1', 'Sent')).toBe(false);
  });
});

describe('the rows drawn', () => {
  it('All Inboxes from two accounts, unless hidden', () => {
    expect(showAllInboxesRow(1)).toBe(false);
    expect(showAllInboxesRow(2)).toBe(true);
    expect(showAllInboxesRow(3, { allInboxes: true })).toBe(false);
  });

  it('a folded group draws none of its accounts, the active one included; ungrouped always draws', () => {
    const accounts = [{ id: 'a1' }, { id: 'a2' }];
    expect(sectionAccounts({ name: 'Work', accounts }, true)).toEqual([]);
    expect(sectionAccounts({ name: 'Work', accounts }, false)).toBe(accounts);
    expect(sectionAccounts({ name: null, accounts }, true)).toBe(accounts);
  });
});

describe('launchTarget', () => {
  it('opens All Inboxes at launch once two accounts are shown', () => {
    expect(launchTarget(2, {}, 'a1')).toEqual({ allInboxes: true, accountId: 'a1' });
  });
  it('opens the one account when only one is shown', () => {
    expect(launchTarget(1, {}, 'a1')).toEqual({ allInboxes: false, accountId: 'a1' });
  });
  it('opens the account when Customize Sidebar hides All Inboxes', () => {
    expect(launchTarget(3, { allInboxes: true }, 'a1')).toEqual({ allInboxes: false, accountId: 'a1' });
  });
});
