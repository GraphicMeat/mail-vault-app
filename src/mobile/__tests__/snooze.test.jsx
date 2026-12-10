// @vitest-environment jsdom
// Desktop's Snooze (SnoozePicker.jsx) on the phone: desktop's presets with the time each comes
// to, or a date and time; a pick snoozes the open message through the engine
// (`mobile.snooze.create`, snooze.rs). It sits under the viewer's More for IMAP accounts.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import SnoozeSheet, { snoozable } from '../SnoozeSheet.jsx';
import { READER_ACTIONS, fromDesktop } from '../quickActions.js';
import { daemonCall } from '../transport.js';
import { snoozePresets } from '../../utils/snoozePresets.js';
import { t } from '../i18n.js';

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(),
  listen: vi.fn(() => () => {}),
}));

const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const ROW = { uid: 7, subject: 's' };

beforeEach(() => {
  daemonCall.mockResolvedValue({ snoozed: 1, skipped: 0 });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('Snooze on the phone', () => {
  it('lists desktop\'s presets and snoozes the message until the one picked', async () => {
    const onDone = vi.fn();
    render(<SnoozeSheet accountId="a1" folder="INBOX" row={ROW} onDone={onDone} onClose={vi.fn()} />);
    const presets = snoozePresets(Date.now());
    const shown = [...document.querySelectorAll('[data-mv-snooze]')].map((b) => b.getAttribute('data-mv-snooze'));
    expect(shown).toEqual(presets.map((p) => p.id));
    expect(screen.getByText(t('snooze.title'))).toBeTruthy();
    fireEvent.click(document.querySelector('[data-mv-snooze="tomorrow"]'));
    await flush();
    const [method, params] = daemonCall.mock.calls[0];
    expect(method).toBe('mobile.snooze.create');
    expect(params).toMatchObject({ accountId: 'a1', folder: 'INBOX', uids: [7] });
    expect(params.wakeAt).toBe(snoozePresets(Date.now()).find((p) => p.id === 'tomorrow').at);
    expect(onDone).toHaveBeenCalled();
  });

  it('a date and time of the user\'s own', async () => {
    render(<SnoozeSheet accountId="a1" folder="INBOX" row={ROW} onDone={vi.fn()} onClose={vi.fn()} />);
    const confirm = screen.getByRole('button', { name: t('snooze.confirm') });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(t('snooze.pickTime')), { target: { value: '2099-01-02T09:30' } });
    fireEvent.click(confirm);
    await flush();
    expect(daemonCall.mock.calls[0][1].wakeAt).toBe(new Date('2099-01-02T09:30').getTime());
  });

  it('a refusal stays on the sheet', async () => {
    daemonCall.mockRejectedValueOnce(Object.assign(new Error('snooze is not available for this account'), { code: 'INVALID' }));
    const onDone = vi.fn();
    render(<SnoozeSheet accountId="a1" folder="INBOX" row={ROW} onDone={onDone} onClose={vi.fn()} />);
    fireEvent.click(document.querySelector('[data-mv-snooze="nextWeek"]'));
    await flush();
    expect(onDone).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain(t('snooze.unavailable'));
  });

  it('is a viewer action for IMAP accounts, and the desktop bar maps onto it', () => {
    expect(READER_ACTIONS).toContain('snooze');
    expect(fromDesktop(['snooze', 'move'])).toEqual(['snooze', 'move']);
    expect(snoozable({ kind: 'imap' })).toBe(true);
    expect(snoozable({ kind: 'graph' })).toBe(false);
    expect(snoozable({ kind: 'jmap' })).toBe(false);
  });
});
