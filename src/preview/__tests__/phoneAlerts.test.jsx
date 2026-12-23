// @vitest-environment jsdom
// The phone's web view has no alert panel: `alert()` shows nothing there, so a refused password in
// Account settings said nothing. The phone shows these messages itself.
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { installAlerts, PhoneAlerts } from '../phoneAlerts';

const native = window.alert;
afterEach(() => { cleanup(); window.alert = native; });

it('shows what alert() says until it is dismissed', () => {
  window.alert = vi.fn();
  installAlerts();
  render(<PhoneAlerts />);
  act(() => window.alert('Could not save the new password.'));
  expect(screen.getByText('Could not save the new password.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByText('Could not save the new password.')).toBeNull();
});
