// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

// On a phone (the workspace build, where PanelSheet exists) the hide view mail picker is a bottom
// sheet with its OK, not a centred dialog.
vi.mock('../ui/primitives.js', async (importOriginal) => ({
  ...(await importOriginal()),
  PanelSheet: ({ title, confirm, onConfirm, children }) => (
    <div data-testid="panel-sheet" data-title={title}>
      {children}
      <button type="button" onClick={onConfirm}>{confirm}</button>
    </div>
  ),
}));

import { HideViewMailButton } from '../HideViewMailButton';
import { useViewStore } from '../../stores/viewStore';
import { useSettingsStore } from '../../stores/settingsStore';

afterEach(cleanup);

it('opens the picker as a sheet whose OK saves the pick', () => {
  useViewStore.setState({ views: [{ id: 'v1', name: 'Bills', def: {} }], loadViews: async () => {}, loadPickerMembers: async () => null });
  useSettingsStore.setState({ hideViewMailViews: null });
  render(<HideViewMailButton />);
  fireEvent.click(screen.getByTestId('hide-view-mail-config'));
  const sheet = screen.getByTestId('panel-sheet');
  expect(screen.queryByTestId('hide-view-mail-modal')).toBeNull();
  fireEvent.click(sheet.querySelector('[data-view-id="v1"]'));
  fireEvent.click(screen.getByRole('button', { name: /ok/i }));
  expect(useSettingsStore.getState().hideViewMailViews).toEqual(['v1']);
});
