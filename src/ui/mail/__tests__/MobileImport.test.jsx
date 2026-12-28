// @vitest-environment jsdom
import React from 'react';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const order = [];
vi.mock('../../../mobile/ImportFromDesktop', () => ({ default: ({ onImport }) => <button onClick={() => onImport({ frames: ['f'], password: 'p' })}>scan</button> }));
vi.mock('../../../mobile/store', () => ({ useMobileStore: { getState: () => ({
  accounts: [], importFromDesktop: async () => ({ ok: true, imported: [], existing: ['a@x.test'], settingsApplied: true }),
}) } }));
vi.mock('../../../preview/workspace', () => ({ reloadAccounts: async () => { order.push('accounts'); } }));
vi.mock('../../../preview/storage', () => ({ reloadPhoneSettings: async () => { order.push('settings'); } }));
vi.mock('../../../stores/lifecycleStore', () => ({ useLifecycleStore: { getState: () => ({ sync: () => { order.push('lessons'); } }) } }));

const { MobileImport } = await import('../MobileImport');

it('lists the lessons the code brought once the settings they count from are read', async () => {
  render(<MobileImport />);
  fireEvent.click(screen.getByRole('button'));
  fireEvent.click(await screen.findByText('scan'));
  await waitFor(() => expect(order).toEqual(['accounts', 'settings', 'lessons']));
});
