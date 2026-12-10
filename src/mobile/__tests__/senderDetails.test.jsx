// @vitest-environment jsdom
// Desktop's sender details popover and insights panel on the phone (featureParity `senderDetails`):
// the viewer's sender opens a sheet with the name and address, To and CC, the mailing list it came
// through, and the engine's insights (`mobile.sender.insights`); Reply starts a reply.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [], insights: null, reply: null }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.message.body') return engine.reply;
    if (method === 'mobile.sender.insights') return engine.insights;
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
  openFile: vi.fn(async () => {}),
  shareFile: vi.fn(async () => {}),
}));

const { default: Viewer } = await import('../Viewer.jsx');
const { default: SenderDetails } = await import('../SenderDetails.jsx');

const day = 86_400_000;
const row = {
  uid: 7, subject: 'Invoice', fromName: 'Ada Lovelace', fromAddress: 'ada@example.test',
  to: [{ name: 'Grace', address: 'grace@example.test' }],
  dateMs: Date.UTC(2026, 10, 3, 10, 0), snippet: '', seen: true, flagged: false, hasAttachments: false,
};
const body = (over = {}) => ({ html: '<p>Hi</p>', text: null, attachments: [], remoteImages: 0, trackers: 0, gone: false, ...over });
const insights = (over = {}) => ({
  received: 3, sent: 1, total: 4, firstMs: Date.UTC(2026, 0, 10), lastMs: Date.UTC(2026, 2, 20), perMonth: 2,
  topSubjects: ['Invoice', 'Lunch'], accounts: ['me@home.test', 'me@work.test'], ...over,
});

beforeEach(() => { engine.calls = []; engine.insights = insights(); engine.reply = body(); });
afterEach(cleanup);

describe('sender details sheet', () => {
  it('the viewer sender opens it', async () => {
    render(<Viewer accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: new RegExp(t('email.senderPopover.senderDetails')) }));
    await waitFor(() => expect(document.querySelector('[data-mv-sender-sheet]')).toBeTruthy());
    expect(engine.calls).toContainEqual(['mobile.sender.insights', { address: 'ada@example.test' }]);
  });

  it('shows who, where it went, and the insights', async () => {
    render(<SenderDetails row={row} body={body({ cc: [{ name: '', address: 'cy@example.test' }], listId: 'news.example.test' })} onClose={() => {}} onReply={() => {}} />);
    const sheet = document.querySelector('[data-mv-sender-sheet]');
    expect(sheet.textContent).toContain(t('email.senderPopover.senderDetails'));
    expect(sheet.textContent).toContain('Ada Lovelace');
    expect(sheet.textContent).toContain('ada@example.test');
    expect(sheet.textContent).toContain(t('email.header.to', { to: 'Grace' }));
    expect(sheet.textContent).toContain(t('email.header.cc', { cc: 'cy@example.test' }));
    expect(sheet.textContent).toContain(t('email.viaList', { listName: 'news.example.test' }));
    await waitFor(() => expect(sheet.textContent).toContain(t('insights.chart.counts', { received: 3, sent: 1 })));
    expect(sheet.textContent).toContain(t('mobile.sender.firstContact'));
    expect(sheet.textContent).toContain(t('contacts.sort.last'));
    expect(sheet.textContent).toContain(t('mobile.sender.perMonth', { n: 2 }));
    expect(sheet.textContent).toContain('Invoice, Lunch');
    expect(sheet.textContent).toContain(t('mobile.sender.seenIn'));
    expect(sheet.textContent).toContain('me@work.test');
  });

  it('rare senders read as less than monthly; one account hides Seen in', async () => {
    engine.insights = insights({ perMonth: 0, accounts: ['me@home.test'] });
    render(<SenderDetails row={row} body={body()} onClose={() => {}} onReply={() => {}} />);
    await waitFor(() => expect(document.body.textContent).toContain(t('mobile.sender.lessThanMonthly')));
    expect(document.body.textContent).not.toContain(t('mobile.sender.seenIn'));
  });

  it('no history: no insights block', async () => {
    engine.insights = insights({ total: 0, received: 0, sent: 0, firstMs: null, lastMs: null, topSubjects: [], accounts: [] });
    render(<SenderDetails row={row} body={body()} onClose={() => {}} onReply={() => {}} />);
    await waitFor(() => expect(engine.calls.some(([m]) => m === 'mobile.sender.insights')).toBe(true));
    expect(document.querySelector('[data-mv-sender-insights]')).toBeNull();
  });

  it('Reply starts a reply', () => {
    const onReply = vi.fn();
    render(<SenderDetails row={row} body={body()} onClose={() => {}} onReply={onReply} />);
    fireEvent.click(screen.getByRole('button', { name: t('emailActionBar.reply') }));
    expect(onReply).toHaveBeenCalled();
  });
});
