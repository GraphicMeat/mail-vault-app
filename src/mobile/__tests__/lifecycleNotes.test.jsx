// @vitest-environment jsdom
// Desktop's Premium notes pinned above the inbox (LifecycleNotes.jsx): the engine decides what is
// due (`mobile.lifecycle.sync`); a row opens the note, whose button opens the store paywall (never
// a web price), and the X dismisses it for good.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const calls = [];
let answer = { rows: [{ id: 'free-nudge', kind: 'free-nudge', atMs: Date.now(), seen: false }] };
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params) => { calls.push([method, params]); return method === 'mobile.lifecycle.sync' ? answer : { ok: true }; }),
  listen: vi.fn(async () => () => {}),
}));

const { default: LifecycleNotes, useLifecycle } = await import('../LifecycleNotes.jsx');
const { t } = await import('../i18n.js');
const { useMobileStore } = await import('../store.js');

beforeEach(() => { calls.length = 0; useLifecycle.setState({ rows: [], openId: null }); });
afterEach(cleanup);

describe('LifecycleNotes', () => {
  it('pins the due note under its list name and opens it', async () => {
    const openPaywall = vi.spyOn(useMobileStore.getState(), 'openPaywall');
    render(<LifecycleNotes />);
    const list = await screen.findByRole('list', { name: t('lifecycle.listTitle') });
    expect(list.textContent).toContain(t('lifecycle.freeNudge.subject'));
    fireEvent.click(screen.getByRole('button', { name: new RegExp(t('lifecycle.freeNudge.subject')) }));
    expect(calls).toContainEqual(['mobile.lifecycle.markSeen', { id: 'free-nudge' }]);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(t('mobile.premium.heading'));
    fireEvent.click(screen.getByRole('button', { name: t('common.upgrade') }));
    expect(openPaywall).toHaveBeenCalled();
  });

  it('dismisses a note for good', async () => {
    render(<LifecycleNotes />);
    fireEvent.click(await screen.findByRole('button', { name: t('lifecycle.dismiss') }));
    expect(calls).toContainEqual(['mobile.lifecycle.dismiss', { id: 'free-nudge' }]);
    await waitFor(() => expect(screen.queryByRole('list', { name: t('lifecycle.listTitle') })).toBe(null));
  });

  it('shows nothing for an unknown kind', async () => {
    answer = { rows: [{ id: 'x', kind: 'from-the-future', atMs: 1, seen: false }] };
    render(<LifecycleNotes />);
    await waitFor(() => expect(calls.some(([m]) => m === 'mobile.lifecycle.sync')).toBe(true));
    expect(screen.queryByRole('list')).toBe(null);
  });
});
