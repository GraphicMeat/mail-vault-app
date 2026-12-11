// @vitest-environment jsdom
// Desktop's Focus timer and lock on the phone (FocusSession.jsx): a sheet to start one (Premium),
// a lock over the whole app with the countdown, and Unlock early asking first. The engine keeps
// the session (`mobile.focus.*`) so a restart comes back covered and notifications wait.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const calls = [];
let session = { endsAt: null, durationMin: 25, scene: 'countryside' };
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params) => {
    calls.push([method, params]);
    if (method === 'mobile.focus.start') session = { endsAt: Date.now() + params.minutes * 60_000, durationMin: params.minutes, scene: params.scene };
    if (method === 'mobile.focus.stop') session = { ...session, endsAt: null };
    return session;
  }),
  listen: vi.fn(async () => () => {}),
}));

const { FocusSheet, FocusLock, useFocus } = await import('../FocusSession.jsx');
const { t } = await import('../i18n.js');
const { useMobileStore } = await import('../store.js');

beforeEach(() => { calls.length = 0; session = { endsAt: null, durationMin: 25, scene: 'countryside' }; useFocus.setState({ endsAt: null, durationMin: 25, scene: 'countryside', now: Date.now() }); });
afterEach(cleanup);

describe('FocusSheet', () => {
  it('asks for Premium first', () => {
    useMobileStore.setState({ premium: { premium: false, source: null, expiresMs: null } });
    render(<FocusSheet onClose={vi.fn()} />);
    expect(screen.getByText(t('focus.upsell'))).toBeTruthy();
    expect(screen.getByRole('button', { name: t('common.upgrade') })).toBeTruthy();
  });

  it('starts a session with a preset and a scene', async () => {
    useMobileStore.setState({ premium: { premium: true, source: 'apple', expiresMs: Date.now() + 86_400_000 } });
    const onClose = vi.fn();
    render(<FocusSheet onClose={onClose} />);
    expect(screen.getByText(t('focus.startHint'))).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: t('focus.min', { n: 45 }) }));
    fireEvent.click(screen.getByRole('radio', { name: t('focus.sceneSea') }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('bulk.ops.start') })); });
    expect(calls).toContainEqual(['mobile.focus.start', { minutes: 45, scene: 'sea' }]);
    expect(useFocus.getState().endsAt).toBeGreaterThan(Date.now());
    expect(onClose).toHaveBeenCalled();
  });
});

describe('FocusLock', () => {
  it('covers the app with the countdown and unlocks early only after asking', async () => {
    useFocus.setState({ endsAt: Date.now() + 10 * 60_000, durationMin: 10, scene: 'none', now: Date.now() });
    render(<FocusLock />);
    expect(screen.getByRole('dialog', { name: t('focus.lockedTitle') })).toBeTruthy();
    expect(screen.getByText('10:00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('focus.unlockEarly') }));
    fireEvent.click(screen.getByRole('button', { name: t('focus.keepGoing') }));
    expect(useFocus.getState().endsAt).not.toBe(null);
    fireEvent.click(screen.getByRole('button', { name: t('focus.unlockEarly') }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('focus.unlockAnyway') })); });
    expect(calls.some(([m]) => m === 'mobile.focus.stop')).toBe(true);
    expect(useFocus.getState().endsAt).toBe(null);
    expect(screen.getByText(t('focus.earlyTitle'))).toBeTruthy();
  });
});
