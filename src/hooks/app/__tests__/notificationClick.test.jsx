// @vitest-environment jsdom
// A clicked notification while something sits over the mail: the mail opens behind it, and what the
// person was doing stays as it was.
import React from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: { getByLabel: vi.fn(async () => null) } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ emitTo: vi.fn(), listen: vi.fn(async () => () => {}) }));
vi.mock('../../../services/daemonClient', () => ({ daemonCall: vi.fn(async () => ({ available: true, viewIds: [] })) }));

import '../../../services/workflows/bindStoreActions';
import { FocusLock } from '../../../components/FocusLock';
import { useFocusStore } from '../../../stores/focusStore';
import { useMailStore } from '../../../stores/mailStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { useComposeWindows } from '../useComposeWindows';
import { useOverlayPages } from '../useOverlayPages';

const actions = { activateAccount: useMailStore.getState().activateAccount, selectEmail: useMailStore.getState().selectEmail };
beforeEach(() => {
  useMailStore.setState({ accounts: [{ id: 'a1', email: 'a@x' }], activeAccountId: 'a1', activeMailbox: 'Work', unifiedInbox: false,
    mailboxScope: null, selectedEmailId: null,
    activateAccount: vi.fn(async (activeAccountId, activeMailbox) => useMailStore.setState({ activeAccountId, activeMailbox })),
    selectEmail: vi.fn(async key => useMailStore.setState({ selectedEmailId: key })) });
});
afterEach(() => { cleanup(); useFocusStore.setState({ endsAt: null }); useMailStore.setState(actions); });

const click = async () => {
  const { result } = renderHook(() => useOverlayPages());
  await act(() => result.current.openMailTarget({ accountId: 'a1', mailbox: 'INBOX', uid: 7 }));
  expect(useMailStore.getState()).toMatchObject({ activeMailbox: 'INBOX', selectedEmailId: 7 });
};

it('keeps a mail being written', async () => {
  const { result } = renderHook(() => useComposeWindows());
  await act(async () => result.current.openCompose({ initialData: { to: 'bob@x.test', subject: 'Half', body: 'written' } }));
  const before = result.current.composeWindows;
  expect(before).toHaveLength(1);
  await click();
  expect(result.current.composeWindows).toEqual(before);
});

it('leaves a focus session locked', async () => {
  useFocusStore.setState({ endsAt: Date.now() + 600_000, scene: 'none' });
  render(<FocusLock />);
  await click();
  expect(screen.getByTestId('focus-lock')).toBeTruthy();
  expect(useFocusStore.getState().endsAt).toBeTruthy();
});

it('leaves onboarding on screen', async () => {
  useSettingsStore.setState({ onboardingComplete: false });
  await click();
  expect(useSettingsStore.getState().onboardingComplete).toBe(false);
});
