// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: () => Promise.reject(new Error('ENOENT')),
  writeTextFile: () => Promise.resolve(),
  exists: () => Promise.resolve(false),
  mkdir: () => Promise.resolve(),
  remove: () => Promise.resolve(),
}));

vi.mock('../../../stores/settingsStore.js', async (actual) => ({ ...await actual(), hasPremiumAccess: () => true }));
const { useMailStore } = await import('../../../stores/mailStore.js');
const { default: MigrationSettings } = await import('../MigrationSettings');
const { setLocale } = await import('../../../i18n/index.js');

afterEach(async () => { cleanup(); await setLocale('en'); });

const accounts = [
  { id: 'j', email: 'han@jmap.test', jmapSessionUrl: 'https://jmap.test/session' },
  { id: 'i', email: 'luke@mock.test' },
];

it('labels a JMAP account JMAP, not IMAP', () => {
  useMailStore.setState({ accounts });
  render(<MigrationSettings />);
  expect(screen.getByRole('button', { name: /han@jmap/ }).textContent).toContain('JMAP');
  expect(screen.getByRole('button', { name: /luke@mock/ }).textContent).toContain('IMAP');
});

it('names its steps in the app language', async () => {
  await setLocale('de');
  useMailStore.setState({ accounts });
  render(<MigrationSettings />);
  expect(screen.queryByText('Destination')).toBeNull();
});
