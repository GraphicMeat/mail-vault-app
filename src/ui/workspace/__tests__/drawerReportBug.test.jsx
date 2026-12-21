// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// jsdom has no CSS.escape; React Aria asks for it.
globalThis.CSS ??= {};
globalThis.CSS.escape ??= (value) => String(value);

vi.mock('../useNarrow', () => ({ useNarrow: () => true, useFoldSplit: () => false, useFoldable: () => false }));
import { ResponsiveNavigation } from '../ResponsiveNavigation';
import { BugReportDialog } from '../../../components/BugReportDialog';

afterEach(cleanup);

function Sidebar({ onReportBug }) {
  return <button onClick={onReportBug}>Sidebar bug</button>;
}
function Shell({ onEmail }) {
  const [bug, setBug] = useState(false);
  return (
    <ResponsiveNavigation
      overlay={<BugReportDialog open={bug} onClose={() => setBug(false)} onEmail={() => { setBug(false); onEmail?.(); }} />}
    >
      <Sidebar onReportBug={() => setBug(true)} onCompose={() => {}} onOpenSettings={() => {}} />
    </ResponsiveNavigation>
  );
}
async function openBug(onEmail) {
  render(<Shell onEmail={onEmail} />);
  await act(async () => { fireEvent.click(document.querySelector('.compact-actions [aria-haspopup="dialog"]')); });
  const row = await screen.findByText('Sidebar bug');
  await act(async () => { fireEvent.click(row); });
  expect(document.querySelector('.compact-drawer')).not.toBeNull();
  expect(row.isConnected).toBe(true);
  return { row, dialog: await screen.findByTestId('bug-report-dialog') };
}

// Closing Report a bug left the message list on screen: the phone's drawer had closed under it.
it('returns to the same drawer when Report a bug closes', async () => {
  const { row, dialog } = await openBug();
  expect(row.isConnected).toBe(true);
  // React Aria makes everything outside the drawer inert, so the dialog lives inside it.
  expect(document.querySelector('.compact-drawer-body').contains(dialog)).toBe(true);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close' })); });
  expect(screen.queryByTestId('bug-report-dialog')).toBeNull();
  expect(row.isConnected).toBe(true);
});

it('closes the drawer when the report goes by email, for the compose window', async () => {
  const onEmail = vi.fn();
  const { dialog } = await openBug(onEmail);
  await act(async () => { fireEvent.click(dialog.querySelector('[data-testid="bug-option-email"] button')); });
  expect(onEmail).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(document.querySelector('.compact-drawer')).toBeNull());
});
