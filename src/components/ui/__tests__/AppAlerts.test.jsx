// @vitest-environment jsdom
// The app shows what `alert()` says in its own dialog, on the desktop and on the phone.
import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { installAlerts, AppAlerts } from '../AppAlerts';

const native = window.alert;
afterEach(() => { cleanup(); window.alert = native; });

it('shows what alert() says until it is dismissed', () => {
  window.alert = vi.fn();
  installAlerts();
  render(<AppAlerts />);
  act(() => { void window.alert('Could not save the new password.'); });
  // A dialog, as alert() is: a toast sits under Settings, where these messages come from.
  expect(within(screen.getByRole('alertdialog')).getByText('Could not save the new password.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'OK' }));
  expect(screen.queryByText('Could not save the new password.')).toBeNull();
});

it('tells the caller when it was dismissed, and keeps a second message for after the first', async () => {
  installAlerts();
  render(<AppAlerts />);
  const reload = vi.fn();
  act(() => { void window.alert('Backup restored.').then(reload); void window.alert('Second.'); });
  expect(screen.queryByText('Second.')).toBeNull();
  expect(reload).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'OK' })));
  expect(reload).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Second.')).toBeTruthy();
});
