// @vitest-environment jsdom
// The folder drawer's head is its close button (the accounts are the list under it). Each folder
// row wears desktop's mailbox glyph (src/utils/mailboxIcon.js, shared with desktop's FolderTree),
// and Drafts, Follow up and Settings wear the glyphs desktop's sidebar gives them.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { t } from '../i18n.js';
import { ALL_INBOXES } from '../folders.js';

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async () => ({})),
  listen: vi.fn(() => () => {}),
}));

const { default: FolderDrawer } = await import('../FolderDrawer.jsx');
const { getMailboxIcon } = await import('../../utils/mailboxIcon.js');
const FolderTree = await import('../../components/FolderTree.jsx');

afterEach(cleanup);

const folder = (path, specialUse = null, extra = {}) => ({ path, name: path, specialUse, unseen: 0, total: 0, depth: 0, noselect: false, ...extra });
const account = { id: 'a1', email: 'ada@example.test', displayName: 'Ada Lovelace' };
const glyphOf = (el) => [...el.querySelector('svg').classList].find((c) => c.startsWith('lucide-'));

function draw(props = {}) {
  return render(
    <FolderDrawer
      account={account}
      folders={[folder('INBOX', '\\Inbox'), folder('Sent', '\\Sent'), folder('Bin', '\\trash'), folder('Projects')]}
      activeFolder="INBOX"
      onSelect={() => {}}
      onClose={() => {}}
      onDrafts={() => {}}
      followUps={1}
      onFollowUps={() => {}}
      onSettings={() => {}}
      {...props}
    />,
  );
}

describe('the drawer head', () => {
  it('is the close button only: the accounts are the list below, not a switcher button', () => {
    const onClose = vi.fn();
    draw({ onClose });
    const drawer = screen.getByRole('dialog', { name: t('mobile.drawer.title') });
    const head = drawer.querySelector('.mv-drawer__head');
    expect([...head.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual([t('common.close')]);
    expect(within(drawer).queryByRole('button', { name: t('mobile.switcher.open', { email: 'ada@example.test' }) })).toBeNull();
    fireEvent.click(within(head).getByRole('button', { name: t('common.close') }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('the drawer rows wear desktop glyphs', () => {
  it('a folder wears its mailbox glyph: Sent the Send glyph, a plain folder the Folder glyph', () => {
    draw();
    const row = (name) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
    expect(glyphOf(row(t('sidebar.inbox')))).toBe('lucide-inbox');
    expect(glyphOf(row(t('mobile.folder.sent')))).toBe('lucide-send');
    // The engine passes the server's spelling of the special use; any case is the same folder.
    expect(glyphOf(row(t('mobile.folder.trash')))).toBe('lucide-trash2');
    expect(glyphOf(row('Projects'))).toBe('lucide-folder');
    for (const svg of document.querySelectorAll('.mv-folder__icon svg')) expect(svg.getAttribute('aria-hidden')).toBe('true');
  });

  it('Drafts, Follow up and Settings wear the glyphs desktop gives them', () => {
    draw();
    expect(glyphOf(document.querySelector('[data-mv-drafts]'))).toBe('lucide-file');
    expect(glyphOf(document.querySelector('[data-mv-followups-open]'))).toBe('lucide-bell');
    expect(glyphOf(document.querySelector('[data-mv-settings]'))).toBe('lucide-settings');
  });
});

describe('one Drafts in the drawer', () => {
  const draftsNamed = () => [...document.querySelectorAll('.mv-folder')]
    .filter((el) => [t('sidebar.drafts'), t('mobile.drafts.title')].includes(el.querySelector('.mv-folder__name')?.textContent));
  const withDrafts = (use = '\\Drafts', extra = {}) => [folder('INBOX', '\\Inbox'), folder('Drafts', use, extra), folder('Sent', '\\Sent')];

  it('with a Drafts folder there is one Drafts row: the folder, with the local drafts as its count', () => {
    const onSelect = vi.fn();
    const onDrafts = vi.fn();
    draw({ folders: withDrafts(), drafts: 2, onSelect, onDrafts });
    const rows = draftsNamed();
    expect(rows.length).toBe(1);
    expect(within(rows[0]).getByLabelText(t('mobile.drafts.count', { count: 2 })).textContent).toBe('2');
    expect(glyphOf(rows[0])).toBe('lucide-file');
    fireEvent.click(rows[0]);
    expect(onSelect).toHaveBeenCalledWith('Drafts');
    expect(onDrafts).not.toHaveBeenCalled();
  });

  it('knows the Drafts folder in any spelling of its special use', () => {
    draw({ folders: withDrafts('\\drafts'), drafts: 1 });
    expect(draftsNamed().length).toBe(1);
    expect(screen.getByLabelText(t('mobile.drafts.count', { count: 1 }))).toBeTruthy();
  });

  it('with no local drafts the Drafts folder shows what it showed before', () => {
    draw({ folders: withDrafts('\\Drafts', { unseen: 3 }), drafts: 0 });
    const rows = draftsNamed();
    expect(rows.length).toBe(1);
    expect(within(rows[0]).getByLabelText(t('mobile.unreadCount', { count: 3 })).textContent).toBe('3');
    expect(screen.queryByLabelText(t('mobile.drafts.count', { count: 0 }))).toBeNull();
  });

  it('keeps the local Drafts row without a Drafts folder, with a Drafts folder that cannot be opened, and in All Inboxes', () => {
    const onDrafts = vi.fn();
    draw({ drafts: 2, onDrafts });
    fireEvent.click(screen.getByLabelText(t('mobile.drafts.count', { count: 2 })).closest('button'));
    expect(onDrafts).toHaveBeenCalledTimes(1);
    cleanup();
    draw({ folders: withDrafts('\\Drafts', { noselect: true }), drafts: 2 });
    expect(screen.getByLabelText(t('mobile.drafts.count', { count: 2 })).closest('.mv-drawer__local')).toBeTruthy();
    cleanup();
    draw({ folders: withDrafts(), activeFolder: ALL_INBOXES, drafts: 2 });
    expect(draftsNamed().length).toBe(1);
    expect(screen.getByLabelText(t('mobile.drafts.count', { count: 2 })).closest('.mv-drawer__local')).toBeTruthy();
  });
});

describe('mailboxIcon.js', () => {
  it('is the one desktop FolderTree uses, re-exported from there', () => {
    expect(FolderTree.getMailboxIcon).toBe(getMailboxIcon);
    expect(getMailboxIcon({ path: 'Sent', specialUse: '\\Sent' }).displayName).toBe('Send');
    expect(getMailboxIcon({ path: 'INBOX' }).displayName).toBe('Inbox');
    expect(getMailboxIcon({ path: 'X', local: true }).displayName).toBe('HardDrive');
    expect(getMailboxIcon({ path: 'X' }).displayName).toBe('Folder');
  });
});
