// @vitest-environment jsdom
// A list row in All Inboxes lights its account in the sidebar while pointed at. An account folded
// away inside a collapsed group has no row to light, so its group's header lights instead.
import React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { AccountSections } from '../AccountSections';
import { useAccountHoverStore } from '../../../stores/accountHoverStore';

beforeEach(() => useAccountHoverStore.setState({ accountId: null }));
afterEach(cleanup);

const sections = [
  { name: 'Work', accounts: [{ id: 'w1', email: 'w1@example.test' }, { id: 'w2', email: 'w2@example.test' }] },
  { name: null, accounts: [{ id: 'solo', email: 'solo@example.test' }] },
];
const draw = collapsed => render(<AccountSections sections={sections} collapsed={collapsed}
  renderAccount={account => <div key={account.id} data-testid={`account-${account.id}`} />}
  onOpenGroup={() => {}} onToggleGroup={() => {}} />);
const header = () => document.querySelector('.sidebar-group-row');

describe('a pointed account in a group', () => {
  it('lights the collapsed group that hides it', () => {
    draw({ Work: true });
    expect(header().classList.contains('sidebar-account-pointed')).toBe(false);
    act(() => useAccountHoverStore.setState({ accountId: 'w2' }));
    expect(header().classList.contains('sidebar-account-pointed')).toBe(true);
    act(() => useAccountHoverStore.setState({ accountId: null }));
    expect(header().classList.contains('sidebar-account-pointed')).toBe(false);
  });

  it('leaves an open group alone: the account row itself is lit', () => {
    draw({});
    act(() => useAccountHoverStore.setState({ accountId: 'w2' }));
    expect(header().classList.contains('sidebar-account-pointed')).toBe(false);
  });

  it('leaves a collapsed group alone for an account outside it', () => {
    draw({ Work: true });
    act(() => useAccountHoverStore.setState({ accountId: 'solo' }));
    expect(header().classList.contains('sidebar-account-pointed')).toBe(false);
  });
});
