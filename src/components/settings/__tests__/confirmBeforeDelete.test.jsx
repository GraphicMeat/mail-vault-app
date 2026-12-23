// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BehaviorSettings } from '../BehaviorSettings';
import { useSettingsStore } from '../../../stores/settingsStore';
vi.mock('../DefaultMailApp', () => ({ DefaultMailApp: () => null }));
afterEach(() => { cleanup(); useSettingsStore.setState({ confirmBeforeDelete: true }); });

it('offers the delete confirmation choice, asking by default', () => {
  render(<BehaviorSettings />);
  const select = screen.getByTestId('confirm-before-delete-select');
  expect(select.value).toBe('ask');
  expect(screen.getByText('Every delete asks for confirmation first. Delete everywhere has its own setting.')).toBeTruthy();

  fireEvent.change(select, { target: { value: 'skip' } });
  expect(useSettingsStore.getState().confirmBeforeDelete).toBe(false);
  // The hint names the two deletes the choice deliberately does not reach.
  expect(screen.getByText(/Removing the only copy still asks, and Delete everywhere has its own setting/)).toBeTruthy();
});

it('offers what Delete does and whether deleting everywhere asks', () => {
  render(<BehaviorSettings />);
  const does = screen.getByTestId('delete-action-select');
  const asks = screen.getByTestId('confirm-delete-everywhere-select');
  expect([does.value, asks.value]).toEqual(['trash', 'ask']);
  fireEvent.change(does, { target: { value: 'everywhere' } });
  fireEvent.change(asks, { target: { value: 'skip' } });
  expect(useSettingsStore.getState()).toMatchObject({ deleteAction: 'everywhere', confirmDeleteEverywhere: false });
  expect(screen.getByText(/skips Trash and cannot be undone/)).toBeTruthy();
  useSettingsStore.setState({ deleteAction: 'trash', confirmDeleteEverywhere: true });
});
