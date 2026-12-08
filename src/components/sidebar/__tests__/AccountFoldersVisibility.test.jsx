// @vitest-environment jsdom
// What Pinned only, Smart and a fold leave on screen is decided on the tree as drawn, not on path
// prefixes: a parent the server never lists, a hoisted Gmail folder and a Dovecot namespace each
// draw their kept folder in the right place, with no empty heading left behind.
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AccountFolders } from '../AccountFolders';
import { t } from '../../../i18n';

afterEach(cleanup);

const slash = (path, extra = {}) => ({ name: path.split('/').pop(), path, delimiter: '/', ...extra });
const dot = (path, extra = {}) => ({ name: path.split('.').pop(), path, delimiter: '.', ...extra });
const row = path => [...document.querySelectorAll('[data-testid="folder-row"]')].find(node => node.dataset.path === path) || null;
const draw = props => render(<AccountFolders accountId="a" expanded={new Set()} onToggle={() => {}} onSelect={() => {}} {...props} />);

const unlistedParent = [slash('INBOX'), slash('Work/Clients'), slash('Sent', { specialUse: '\\Sent' })];
const gmail = [
  slash('INBOX'), slash('[Gmail]', { noselect: true }), slash('[Gmail]/Sent Mail', { specialUse: '\\Sent' }),
  slash('[Gmail]/All Mail', { specialUse: '\\All' }), slash('Clients'),
];
const dovecot = [dot('INBOX'), dot('INBOX.Work'), dot('INBOX.Work.Clients'), dot('INBOX.Sent'), dot('INBOX.Bills')];

describe('Pinned only on the drawn tree', () => {
  it('draws a pinned folder whose parent the server never lists, under a stand-in parent', () => {
    draw({ mode: 'pinned', mailboxes: unlistedParent, pinned: ['Work/Clients'] });
    expect(row('Work')).toBeTruthy();
    expect(row('Work/Clients')).toBeTruthy();
    expect(row('Sent')).toBeNull();
    expect(screen.getByRole('button', { name: t('sidebar.moreFolders', { count: 1 }) })).toBeTruthy();
  });

  it('draws a hoisted Gmail folder at the top and no empty [Gmail] heading', () => {
    draw({ mode: 'pinned', mailboxes: gmail, pinned: ['[Gmail]/Sent Mail'] });
    expect(row('[Gmail]/Sent Mail')).toBeTruthy();
    expect(row('[Gmail]')).toBeNull();
    expect(row('[Gmail]/All Mail')).toBeNull();
    expect(screen.getByRole('button', { name: t('sidebar.moreFolders', { count: 2 }) })).toBeTruthy();
  });

  it('draws a pinned Dovecot subfolder under its parent', () => {
    draw({ mode: 'pinned', mailboxes: dovecot, pinned: ['INBOX.Work.Clients'] });
    expect(row('INBOX.Work')).toBeTruthy();
    expect(row('INBOX.Work.Clients')).toBeTruthy();
    expect(row('INBOX.Sent')).toBeNull();
    expect(row('INBOX.Bills')).toBeNull();
    expect(screen.getByRole('button', { name: t('sidebar.moreFolders', { count: 2 }) })).toBeTruthy();
  });

  it('does not count a listed parent drawn for its pinned child as hidden', () => {
    draw({ mode: 'pinned', mailboxes: [slash('INBOX'), slash('Work'), slash('Work/Clients'), slash('Work/Other'), slash('Sent')], pinned: ['Work/Clients'] });
    expect(row('Work')).toBeTruthy();
    expect(row('Work/Other')).toBeNull();
    expect(screen.getByRole('button', { name: t('sidebar.moreFolders', { count: 2 }) })).toBeTruthy();
  });
});

describe('a folded account on the drawn tree', () => {
  it('keeps a pinned folder whose parent the server never lists', () => {
    draw({ folded: true, mailboxes: unlistedParent, pinned: ['Work/Clients'] });
    expect(row('Work/Clients')).toBeTruthy();
    expect(row('INBOX')).toBeNull();
  });

  it('keeps a pinned hoisted Gmail folder without an empty [Gmail] heading', () => {
    draw({ folded: true, mailboxes: gmail, pinned: ['[Gmail]/Sent Mail'] });
    expect(row('[Gmail]/Sent Mail')).toBeTruthy();
    expect(row('[Gmail]')).toBeNull();
  });

  it('keeps the open Dovecot subfolder under its parent', () => {
    draw({ folded: true, mailboxes: dovecot, activeMailbox: 'INBOX.Work.Clients' });
    expect(row('INBOX.Work')).toBeTruthy();
    expect(row('INBOX.Work.Clients').getAttribute('aria-current')).toBe('true');
  });
});
