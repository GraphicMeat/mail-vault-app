import { expect, it } from 'vitest';
import { createReviewCollections } from '../aria/collections';
import { extraMessages, freshInstall } from '../aria/workspaceProfile';
import { verdicts, warnings } from '../aria/examples';

it('keeps Travel plans in the inbox and makes hidden invoices available in their view', () => {
  const messages = extraMessages.map(message => ({
    ...message, mailbox: 'INBOX', flags: [], serverPresent: true,
  }));
  const rpc = createReviewCollections(() => messages);
  const [invoice, travel] = rpc('views.list');
  const held = rpc('views.hidden_members', { viewIds: freshInstall.hideViewMailViews });
  expect(freshInstall.sidebarHidden.views).toBe(false);
  expect(freshInstall.hideViewMail).toBe(true);
  const result = view => rpc('views.evaluate', { viewId: view.id }).rows;
  const [bill] = result(invoice);
  const [trip] = result(travel);
  expect(bill.subject).toMatch(/Invoice/);
  expect(trip.subject).toMatch(/Copenhagen/);
  expect(held.members[bill.accountId].INBOX.uids).toEqual([bill.uid]);
  expect(held.members[trip.accountId]).toBeUndefined();
  messages.splice(messages.indexOf(bill), 1);
  expect(rpc('views.counts')[invoice.id]).toBe(0);
});

it('shows simulated verdicts only when link safety is enabled', () => {
  const rows = warnings.map(({ from }, id) => ({ id, from }));
  expect(verdicts({ rows, linkSafetyEnabled: true }).rows).toEqual({
    0: { _linkAlert: 'red' }, 1: { _senderAlert: 'yellow' },
  });
  expect(verdicts({ rows, linkSafetyEnabled: false }).rows).toEqual({});
});

import { searchDemoMail } from '../aria/mailSearch';

it('searches only the requested accounts, folders and copies with combined operators', () => {
  const request = {
    searchId: 'demo', subject: 'invoice', unread: true, location: 'local',
    targets: [{ accountId: 'a', localMailboxes: ['INBOX'] }],
  };
  const hit = { accountId: 'a', mailbox: 'INBOX', subject: 'Invoice 12', flags: [], to: [], vaultPresent: true };
  const frame = searchDemoMail([hit, { ...hit, accountId: 'b' }, { ...hit, mailbox: 'Sent' },
    { ...hit, flags: ['\\Seen'] }, { ...hit, subject: 'Receipt' }, { ...hit, vaultPresent: false }], request);
  expect(frame).toMatchObject({ searchId: 'demo', terminal: true, rows: [{ ...hit, source: 'local' }] });
});
