// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { t } from '../../i18n';

// On a phone (the workspace build, where PanelSheet exists) the sidebar's More menu is a bottom
// sheet of full-width rows, not a small popover by the button.
vi.mock('../ui/primitives.js', async (importOriginal) => ({
  ...(await importOriginal()),
  PanelSheet: ({ title, children }) => <div data-testid="panel-sheet" data-title={title}>{children}</div>,
}));

import { SidebarMoreMenu } from '../sidebar/SidebarCustomize';

afterEach(cleanup);

it('opens the More menu as a sheet whose rows run their action', () => {
  const onClose = vi.fn();
  const onFoldAll = vi.fn();
  render(<SidebarMoreMenu position={{ top: 0, left: 0 }} onClose={onClose} footerShown linksShown
    onFoldAll={onFoldAll} onUnfoldAll={() => {}} onCustomize={() => {}} />);
  const sheet = screen.getByTestId('panel-sheet');
  expect(screen.queryByTestId('sidebar-more-menu')).toBeNull();
  fireEvent.click(within(sheet).getByRole('button', { name: t('sidebar.foldAll') }));
  expect(onFoldAll).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('draws nothing while closed', () => {
  render(<SidebarMoreMenu position={null} onClose={() => {}} footerShown linksShown onCustomize={() => {}} />);
  expect(screen.queryByTestId('panel-sheet')).toBeNull();
});
