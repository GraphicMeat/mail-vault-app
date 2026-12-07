// @vitest-environment jsdom
//
// The Settings window has no native title bar: its sidebar heading and page
// header are drag regions, and the heading makes room for the traffic lights.
// The same page as a modal inside the main window must not drag that window.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { SettingsPage } from '../../SettingsPage';
import { useMailStore } from '../../../stores/mailStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import '../../../services/workflows/bindStoreActions';

vi.mock('../../../services/db', () => ({ getCachedMailboxes: async () => [], saveAccount: async () => {} }));

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  useMailStore.setState({ accounts: [], activeAccountId: null });
  useSettingsStore.setState({ emailTemplates: [] });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete document.body.dataset.auxiliaryWindow; });

const heading = () => document.querySelector('.settings-sidebar-heading');
const pageHeader = () => document.querySelector('.settings-header');

it('drags the Settings window by its heading and page header', () => {
  document.body.dataset.auxiliaryWindow = 'settings';
  render(<SettingsPage onClose={() => {}} />);
  expect(heading().hasAttribute('data-tauri-drag-region')).toBe(true);
  expect(heading().hasAttribute('data-window-titlebar')).toBe(true);
  expect(pageHeader().hasAttribute('data-tauri-drag-region')).toBe(true);
});

it('does not drag the main window from the Settings modal', () => {
  render(<SettingsPage onClose={() => {}} />);
  expect(heading().hasAttribute('data-tauri-drag-region')).toBe(false);
  expect(pageHeader().hasAttribute('data-tauri-drag-region')).toBe(false);
});
