// @vitest-environment jsdom
// Desktop's one-time code bubble on the phone (featureParity `codeBubble`): the engine reads the
// code out of the mail (`code` on the body reply, core's verification_code.rs); the viewer shows it
// with one tap to copy, and says Copied.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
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

const { default: Viewer } = await import('../Viewer.jsx');
const row = { uid: 7, subject: 'Your sign-in code', fromName: 'Shop', fromAddress: 'no-reply@shop.test', dateMs: Date.UTC(2026, 10, 3), snippet: '', seen: true, flagged: false, hasAttachments: false };
const body = (over = {}) => ({ html: '<p>Code 482913</p>', text: null, attachments: [], remoteImages: 0, trackers: 0, gone: false, ...over });
const writeText = vi.fn(async () => {});

beforeEach(() => {
  engine.reply = body();
  writeText.mockClear();
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(cleanup);

describe('one-time code chip', () => {
  it('shows the code and copies it', async () => {
    engine.reply = body({ code: '482913' });
    render(<Viewer accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
    const chip = await waitFor(() => {
      const el = document.querySelector('[data-mv-code]');
      expect(el).toBeTruthy();
      return el;
    });
    expect(chip.textContent).toContain('482913');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `${t('codeBubble.copy')} 482913` })); });
    expect(writeText).toHaveBeenCalledWith('482913');
    expect(chip.textContent).toContain(t('codeBubble.copied'));
  });

  it('no code, no chip', async () => {
    render(<Viewer accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    expect(document.querySelector('[data-mv-code]')).toBeNull();
  });
});
