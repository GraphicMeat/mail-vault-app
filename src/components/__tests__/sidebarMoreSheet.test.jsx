// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { t } from '../../i18n';

// The phone shell takes the sheet; the desktop shell keeps the menu at any width.
const layout = vi.hoisted(() => ({ narrow: true }));
vi.mock('../../ui/workspace/useNarrow', async (importOriginal) => ({
  ...(await importOriginal()),
  useNarrow: () => layout.narrow,
}));

import { SidebarMoreMenu } from '../sidebar/SidebarCustomize';

beforeEach(() => { document.documentElement.dataset.shell = 'mobile'; });
afterEach(() => { cleanup(); layout.narrow = true; delete document.documentElement.dataset.shell; });

it('opens the More menu as a sheet whose rows run their action', () => {
  const onClose = vi.fn();
  const onFoldAll = vi.fn();
  render(<SidebarMoreMenu position={{ top: 0, left: 0 }} onClose={onClose} footerShown linksShown
    onFoldAll={onFoldAll} onUnfoldAll={() => {}} onCustomize={() => {}} />);
  const sheet = screen.getByRole('dialog', { name: t('sidebar.more') });
  expect(within(sheet).getByTestId('sidebar-more-menu')).toBeTruthy();
  fireEvent.click(within(sheet).getByRole('button', { name: t('sidebar.foldAll') }));
  expect(onFoldAll).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('draws nothing while closed', () => {
  render(<SidebarMoreMenu position={null} onClose={() => {}} footerShown linksShown onCustomize={() => {}} />);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the desktop More menu a menu by the button, privacy a checkbox item', () => {
  delete document.documentElement.dataset.shell;
  layout.narrow = false;
  render(<SidebarMoreMenu position={{ top: 0, left: 0 }} onClose={() => {}} footerShown={false} linksShown
    privacyOn onTogglePrivacy={() => {}} onStartFocus={() => {}} onCustomize={() => {}} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  const menu = screen.getByRole('menu');
  expect(within(menu).getByRole('menuitemcheckbox', { name: t('privacy.title') }).getAttribute('aria-checked')).toBe('true');
  expect(within(menu).getByRole('menuitem', { name: t('sidebar.customize.open') })).toBeTruthy();
});

it('keeps the menu in a narrow desktop window', () => {
  delete document.documentElement.dataset.shell;
  render(<SidebarMoreMenu position={{ top: 0, left: 0 }} onClose={() => {}} footerShown linksShown onCustomize={() => {}} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('menu')).toBeTruthy();
});
