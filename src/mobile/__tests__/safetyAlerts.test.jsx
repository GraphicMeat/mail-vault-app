// @vitest-environment jsdom
// Desktop's sender safety alerts on the phone (featureParity `safetyAlerts`): the engine marks a
// display name dressed as someone else's address or domain (`senderAlert` on the list row and the
// body reply) and a Reply-To that leads elsewhere (`replyToMismatch`, body reply only). The row
// wears desktop's shield, the viewer explains it with desktop's words. Link safety off hides both,
// as on desktop.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ reply: null }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method) => {
    if (method === 'mobile.message.body') return engine.reply;
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
  openFile: vi.fn(async () => {}),
  shareFile: vi.fn(async () => {}),
}));

const { default: MessageRow } = await import('../MessageRow.jsx');
const { default: Viewer } = await import('../Viewer.jsx');
const { useMobileStore } = await import('../store.js');

const row = {
  uid: 7, subject: 'Your refund', fromName: 'support@paypal.com', fromAddress: 'scam@evil.example',
  dateMs: Date.UTC(2026, 10, 3, 10, 0), snippet: '', seen: false, flagged: false, hasAttachments: false,
};
const body = (over = {}) => ({ html: '<p>Hi</p>', text: null, attachments: [], remoteImages: 0, trackers: 0, gone: false, ...over });
const setLinkSafety = (on) => useMobileStore.setState((s) => ({ prefs: { ...s.prefs, linkSafetyEnabled: on } }));

beforeEach(() => { engine.reply = body(); setLinkSafety(true); });
afterEach(cleanup);

describe('sender alert on a list row', () => {
  const renderRow = (r) => render(<MessageRow row={r} index={0} start={0} onOpen={() => {}} />);

  it('red: desktop shield named impersonation', () => {
    const { container } = renderRow({ ...row, senderAlert: 'red' });
    const mark = container.querySelector('[data-mv-sender-alert]');
    expect(mark.getAttribute('data-mv-sender-alert')).toBe('red');
    expect(screen.getByRole('img', { name: t('alert.sender.senderImpersonationDetected') })).toBeTruthy();
  });

  it('yellow: suspicious sender name', () => {
    renderRow({ ...row, senderAlert: 'yellow' });
    expect(screen.getByRole('img', { name: t('alert.sender.suspiciousSenderName') })).toBeTruthy();
  });

  it('no verdict, no mark', () => {
    const { container } = renderRow({ ...row, senderAlert: null });
    expect(container.querySelector('[data-mv-sender-alert]')).toBeNull();
  });

  it('link safety off hides it', () => {
    setLinkSafety(false);
    const { container } = renderRow({ ...row, senderAlert: 'red' });
    expect(container.querySelector('[data-mv-sender-alert]')).toBeNull();
  });
});

describe('sender alerts in the viewer', () => {
  const renderViewer = () => render(<Viewer accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);

  it('explains an impersonating sender with the display name and the real address', async () => {
    engine.reply = body({ senderAlert: 'red' });
    renderViewer();
    const box = await waitFor(() => {
      const el = document.querySelector('[data-mv-sender-alert]');
      expect(el).toBeTruthy();
      return el;
    });
    expect(box.getAttribute('role')).toBe('alert');
    expect(box.textContent).toContain(t('alert.sender.senderImpersonationDetected'));
    // Folded to its title until tapped (senderAlerts.test.jsx).
    fireEvent.click(box.querySelector('.mv-alert__title'));
    expect(box.textContent).toContain(t('alert.sender.senderSDisplayNameShows'));
    expect(box.textContent).toContain(t('alert.sender.displayNameShows'));
    expect(box.textContent).toContain('support@paypal.com');
    expect(box.textContent).toContain(t('alert.sender.actualSenderAddress'));
    expect(box.textContent).toContain('scam@evil.example');
  });

  it('yellow uses the suspicious wording', async () => {
    engine.reply = body({ senderAlert: 'yellow' });
    renderViewer();
    await waitFor(() => expect(document.querySelector('[data-mv-sender-alert="yellow"]')).toBeTruthy());
    expect(document.querySelector('[data-mv-sender-alert]').textContent).toContain(t('alert.sender.suspiciousSenderName'));
    fireEvent.click(document.querySelector('[data-mv-sender-alert] .mv-alert__title'));
    expect(document.querySelector('[data-mv-sender-alert]').textContent).toContain(t('alert.sender.senderSDisplayNameLooks'));
  });

  it('names where replies would go when the Reply-To leads elsewhere', async () => {
    engine.reply = body({ replyToMismatch: { fromDomain: 'bank.test', replyToAddress: 'refunds@other.example', replyToDomain: 'other.example' } });
    renderViewer();
    const box = await waitFor(() => {
      const el = document.querySelector('[data-mv-reply-to-alert]');
      expect(el).toBeTruthy();
      return el;
    });
    expect(box.textContent).toContain(t('alert.replyTo.domainMismatch'));
    fireEvent.click(box.querySelector('.mv-alert__title'));
    expect(box.textContent).toContain(t('alert.replyTo.repliesMessageWouldGoDifferent'));
    expect(box.textContent).toContain('bank.test');
    expect(box.textContent).toContain('refunds@other.example');
  });

  it('nothing to say, nothing shown', async () => {
    renderViewer();
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    expect(document.querySelector('[data-mv-sender-alert]')).toBeNull();
    expect(document.querySelector('[data-mv-reply-to-alert]')).toBeNull();
  });
});
