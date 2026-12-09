// src/components/onboarding/__tests__/appearancePreview.test.jsx
// @vitest-environment jsdom

import { describe, it, expect, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, within } from '@testing-library/react';
import { t } from '../../../i18n';
import { getEmailColors } from '../../../utils/mailChrome';
import { PREVIEW_ACCOUNTS } from '../../../data/previewMail.js';
import { AppearancePreview } from '../AppearancePreview';

afterEach(cleanup);

const base = { layoutMode: 'three-column', sidebarStyle: 'list', viewStyle: 'list', emailListStyle: 'default' };

describe('appearance preview', () => {
  it('shows the three demo accounts', () => {
    render(<AppearancePreview {...base} />);
    expect(PREVIEW_ACCOUNTS).toHaveLength(3);
    for (const a of PREVIEW_ACCOUNTS) {
      expect(screen.getByText(a.name)).toBeTruthy();
    }
  });

  // This is the assertion that keeps the preview honest: it is a drawing of the
  // app, and the one thing it must not lie about is the layout being chosen.
  //
  // It used to assert the reading pane was DROPPED in two-column, which was
  // green and wrong: `App.jsx` keeps the reader in both layouts and only swaps
  // the container between row and column. The preview matched the assertion
  // instead of the app, so picking two-column looked like picking to have
  // nowhere to read a message.
  it('keeps the reading pane in both layouts and only changes where it sits', () => {
    const { rerender } = render(<AppearancePreview {...base} />);
    expect(screen.getByTestId('preview-pane-viewer')).toBeTruthy();
    expect(screen.getByTestId('preview-panes').className).toContain('flex-row');

    rerender(<AppearancePreview {...base} layoutMode="two-column" />);
    expect(screen.getByTestId('preview-pane-viewer')).toBeTruthy();
    expect(screen.getByTestId('preview-panes').className).toContain('flex-col');
    expect(screen.getByTestId('preview-panes').dataset.layout).toBe('two-column');
  });

  // Stacked means the list sits ON TOP of the reader, which is the arrangement
  // `App.jsx` produces with `flex-col` and a bottom border on the list.
  it('puts the list above the reader when stacked', () => {
    render(<AppearancePreview {...base} layoutMode="two-column" />);
    const panes = screen.getByTestId('preview-panes');
    const order = [...panes.children].map(c => c.dataset.testid || c.getAttribute('data-testid'));
    expect(order).toEqual(['preview-list', 'preview-pane-viewer']);
  });

  it('shows message bodies in a full Chat topic instead of email columns', () => {
    render(<AppearancePreview {...base} viewStyle="chat" />);
    expect(screen.queryByTestId('preview-list')).toBeNull();
    expect(screen.queryByTestId('preview-pane-viewer')).toBeNull();
    const chat = within(screen.getByTestId('preview-chat'));
    expect(chat.getByText(t('settings.preview.question'))).toBeTruthy();
    expect(chat.getByText(t('settings.preview.answer'))).toBeTruthy();
  });

  it('demonstrates grouped, expanded and separate messages', () => {
    const { rerender, container } = render(<AppearancePreview {...base} />);
    expect(within(screen.getByTestId('preview-list')).getByText('Nell, Rowan')).toBeTruthy();
    expect(container.querySelectorAll('.onboarding-sample-nested')).toHaveLength(0);
    rerender(<AppearancePreview {...base} threadMode="expandable" />);
    expect(container.querySelectorAll('.onboarding-sample-nested')).toHaveLength(3);
    rerender(<AppearancePreview {...base} threadMode="flat" />);
    expect(within(screen.getByTestId('preview-list')).queryByText('Nell, Rowan')).toBeNull();
    expect(within(screen.getByTestId('preview-list')).getAllByText(t('settings.preview.subject'))).toHaveLength(3);
  });

  it('uses the real email palette and exposes everyday actions without interactive demo controls', () => {
    const { container } = render(<AppearancePreview {...base} palette="graphite" theme="dark" />);
    const body = container.querySelector('[data-email-theme]');
    const swatch = document.createElement('div');
    swatch.style.backgroundColor = getEmailColors('dark', 'graphite').background;
    expect(body.style.backgroundColor).toBe(swatch.style.backgroundColor);
    const actions = within(screen.getByTestId('preview-actions'));
    for (const key of ['emailActionBar.move', 'emailActionBar.markUnread', 'emailActionBar.star', 'common.export']) expect(actions.getByRole('img', { name: t(key) })).toBeTruthy();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('reports the sidebar style and density it was given', () => {
    render(<AppearancePreview {...base} sidebarStyle="tagcloud" emailListStyle="compact" />);
    expect(screen.getByTestId('preview-pane-sidebar').dataset.style).toBe('tagcloud');
    expect(screen.getByTestId('preview-list').dataset.density).toBe('compact');
  });
});

// The sample rows are the list's rows in miniature: the same leading gutter on
// every row, and in an expandable list a disclosure slot on every row, so the
// text starts at one x whether or not a row carries the chevron.
describe('sample row gutter', () => {
  const rows = () => [...screen.getByTestId('preview-list').querySelectorAll('.onboarding-sample-row')];

  it('leads every sample row with the gutter', () => {
    render(<AppearancePreview {...base} threadMode="expandable" />);
    expect(rows().length).toBeGreaterThan(2);
    for (const row of rows()) expect(row.firstElementChild.dataset.testid).toBe('row-gutter');
  });

  it('reserves the disclosure slot on every row of an expandable list only', () => {
    const slots = () => rows().map(row => row.firstElementChild.querySelectorAll(':scope > .row-gutter-slot').length);
    const { rerender } = render(<AppearancePreview {...base} threadMode="expandable" />);
    expect(new Set(slots())).toEqual(new Set([1]));
    rerender(<AppearancePreview {...base} threadMode="grouped" />);
    expect(new Set(slots())).toEqual(new Set([0]));
  });

  // Each sidebar layout draws its own shape, so picking one in onboarding
  // changes the picture (it used to draw stacked whatever was chosen).
  describe('sidebar layout', () => {
    const sidebar = () => screen.getByTestId('preview-pane-sidebar');
    const shown = name => within(sidebar()).queryByText(name);

    it('account list with folders: every account, then a Folders heading, in one list', () => {
      render(<AppearancePreview {...base} sidebarAccounts="list" sidebarFolders="shared" />);
      expect(sidebar().dataset).toMatchObject({ accounts: 'list', folders: 'shared' });
      for (const a of PREVIEW_ACCOUNTS) expect(shown(a.name)).toBeTruthy();
      expect(shown(t('sidebar.folders'))).toBeTruthy();
      expect(sidebar().querySelectorAll('.onboarding-sample-sidebar-section')).toHaveLength(0);
    });

    it('folders in their own section: accounts and folders in two sections', () => {
      render(<AppearancePreview {...base} sidebarAccounts="list" sidebarFolders="separate" />);
      const sections = sidebar().querySelectorAll('.onboarding-sample-sidebar-section');
      expect(sections).toHaveLength(2);
      for (const a of PREVIEW_ACCOUNTS) expect(within(sections[0]).getByText(a.name)).toBeTruthy();
      expect(within(sections[1]).getByText(t('sidebar.inbox'))).toBeTruthy();
    });

    it.each(['shared', 'separate'])('switcher with %s folders: only the chosen account, as a menu, above the folders', folders => {
      render(<AppearancePreview {...base} sidebarAccounts="switcher" sidebarFolders={folders} />);
      expect(sidebar().dataset).toMatchObject({ accounts: 'switcher', folders });
      expect(within(sidebar()).getByTestId('preview-account-switcher').textContent).toContain(PREVIEW_ACCOUNTS[0].name);
      for (const a of PREVIEW_ACCOUNTS.slice(1)) expect(shown(a.name)).toBeNull();
      expect(shown(t('sidebar.inbox'))).toBeTruthy();
      expect(sidebar().querySelectorAll('.onboarding-sample-sidebar-section')).toHaveLength(folders === 'separate' ? 2 : 0);
    });

    it('nested: folders right under the selected account, no Folders heading', () => {
      render(<AppearancePreview {...base} sidebarAccounts="list" sidebarFolders="nested" />);
      expect(sidebar().dataset.folders).toBe('nested');
      expect(shown(t('sidebar.folders'))).toBeNull();
      const nav = sidebar().querySelector('.onboarding-sample-nav');
      const names = [...nav.children].map(el => el.textContent);
      const first = names.findIndex(text => text.endsWith(PREVIEW_ACCOUNTS[0].name));
      const second = names.findIndex(text => text.endsWith(PREVIEW_ACCOUNTS[1].name));
      const folders = names.findIndex(text => text.includes(t('sidebar.inbox')));
      expect(first).toBeGreaterThanOrEqual(0);
      expect(folders).toBe(first + 1);
      expect(second).toBeGreaterThan(folders);
    });

    it('tabs: accounts in the sidebar, folder chips with icons above the message list', () => {
      render(<AppearancePreview {...base} sidebarAccounts="list" sidebarFolders="tabs" />);
      expect(sidebar().dataset.folders).toBe('tabs');
      expect(shown(t('sidebar.inbox'))).toBeNull();
      expect(shown(t('sidebar.folders'))).toBeNull();
      expect(shown(PREVIEW_ACCOUNTS[1].name)).toBeTruthy();
      const chips = within(screen.getByTestId('preview-list')).getByTestId('preview-folder-tabs');
      expect(within(chips).getByText(t('sidebar.inbox'))).toBeTruthy();
      expect(chips.querySelectorAll('svg').length).toBeGreaterThanOrEqual(3);
    });

    it('tabs: no chips for the other folder modes', () => {
      render(<AppearancePreview {...base} sidebarFolders="shared" />);
      expect(screen.queryByTestId('preview-folder-tabs')).toBeNull();
    });
  });
});
