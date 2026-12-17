// @vitest-environment jsdom
// On a narrow screen the account list sits right above the detail and already names the account,
// so the detail drops its own name and address and keeps only the connection status.
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AccountDetailView } from '../AccountsView';

afterEach(cleanup);

const identity = { name: 'karolina@gmail.com', email: 'karolina@gmail.com', color: '#e11d48', initial: 'K', image: null };
const status = { label: 'Connected', tone: 'connected', action: null };

describe('AccountDetailView', () => {
  it('names the account above the tabs', () => {
    render(<AccountDetailView identity={identity} status={status} section="profile" onSection={() => {}}><p>body</p></AccountDetailView>);
    expect(screen.getByRole('heading', { name: 'karolina@gmail.com' })).toBeTruthy();
  });

  it('compact: no second name and address, the status stays', () => {
    render(<AccountDetailView compact identity={identity} status={status} section="profile" onSection={() => {}}><p>body</p></AccountDetailView>);
    expect(screen.queryByRole('heading', { name: 'karolina@gmail.com' })).toBeNull();
    expect(screen.queryByText('karolina@gmail.com')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Connected');
    expect(screen.getByText('body')).toBeTruthy();
  });
});
