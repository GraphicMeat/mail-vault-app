// @vitest-environment jsdom
// On the phone the keyboard comes with the search panel. The panel growing at the same time pushed
// the rows down in steps, past their place and back.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: () => ({
  scrollToIndex: vi.fn(), measure: vi.fn(), measureElement: vi.fn(), getTotalSize: () => 0, getVirtualItems: () => [],
}) }));

const { useMailStore } = await import('../../stores/mailStore');
const { EmailList } = await import('../EmailList');

beforeEach(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  useMailStore.setState({
    accounts: [{ id: 'a', email: 'a@x.test' }], activeAccountId: 'a', activeMailbox: 'INBOX', unifiedInbox: false,
    mailboxes: [], emails: [], localEmails: [], sortedEmails: [], loading: false, totalEmails: 0, viewMode: 'all',
    connectionStatus: 'connected',
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const openSearch = () => {
  const { container } = render(<EmailList layoutMode="three-column" />);
  fireEvent.click(container.querySelector('[aria-controls=mail-search-panel]'));
  const { height, opacity } = container.querySelector('#mail-search-panel').style;
  return [height, opacity];
};

it('opens at its full height at once on the phone', () => {
  vi.stubEnv('ARIA_PHONE', true);
  expect(openSearch()).toEqual(['auto', '1']);
});

it('grows on the desktop', () => {
  // jsdom measures no height; the panel still starts from nothing.
  expect(openSearch()[1]).toBe('0');
});
