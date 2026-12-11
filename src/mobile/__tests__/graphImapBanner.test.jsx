// @vitest-environment jsdom
// Desktop's Graph to IMAP banner on the phone: one row per Outlook account still on Microsoft
// Graph, Switch runs the in-place switch (a sign-in with IMAP scopes), Don't show again is kept.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

const { default: GraphImapBanner, graphImapPending } = await import('../GraphImapBanner.jsx');
const { t } = await import('../i18n.js');

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const graph = { id: 'g1', email: 'ann@outlook.test', kind: 'graph', provider: 'microsoft' };
const imap = { id: 'i1', email: 'bo@outlook.test', kind: 'imap', provider: 'microsoft' };

describe('GraphImapBanner', () => {
  it('lists only Microsoft accounts on Graph', () => {
    expect(graphImapPending([graph, imap, { id: 'x', kind: 'graph' }], {}).map((a) => a.id)).toEqual(['g1']);
    expect(graphImapPending([graph], { g1: true })).toEqual([]);
  });

  it('switches the account in place', async () => {
    const onSwitch = vi.fn(async () => ({ ok: true }));
    render(<GraphImapBanner accounts={[graph, imap]} onSwitch={onSwitch} />);
    expect(screen.getByText(t('graphImapBanner.title', { email: 'ann@outlook.test' }))).toBeTruthy();
    expect(screen.queryByText(t('graphImapBanner.title', { email: 'bo@outlook.test' }))).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t('graphImapBanner.switch') })));
    expect(onSwitch).toHaveBeenCalledWith('g1');
  });

  it('shows why a switch failed, and stays', async () => {
    const onSwitch = vi.fn(async () => ({ ok: false, code: 'AUTH_FAILED' }));
    render(<GraphImapBanner accounts={[graph]} onSwitch={onSwitch} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: t('graphImapBanner.switch') })));
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it("don't show again is kept for that account", () => {
    const { unmount } = render(<GraphImapBanner accounts={[graph]} onSwitch={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: t('graphImapBanner.dismiss') }));
    expect(screen.queryByText(t('graphImapBanner.title', { email: 'ann@outlook.test' }))).toBeNull();
    unmount();
    render(<GraphImapBanner accounts={[graph]} onSwitch={vi.fn()} />);
    expect(screen.queryByText(t('graphImapBanner.title', { email: 'ann@outlook.test' }))).toBeNull();
  });
});
