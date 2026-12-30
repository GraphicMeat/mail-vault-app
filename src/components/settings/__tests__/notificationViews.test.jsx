// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const loadViews = vi.fn().mockResolvedValue(undefined);
vi.mock('../../../services/transport.js', () => ({ send: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../stores/viewStore', () => ({
  useViewStore: (selector) => selector({ loadViews, views: [{ id: 'v1', name: 'Bills', icon: 'tag' }, { id: 'v2', name: 'News', icon: 'tag' }] }),
}));

import { NotificationSettings } from '../NotificationSettings';
import { useSettingsStore, _mergePersistedSettings } from '../../../stores/settingsStore';

const places = () => useSettingsStore.getState().viewNotifications;
const pick = name => screen.getByRole('combobox', { name: `Notifications per view: ${name}` });

beforeEach(() => { loadViews.mockClear(); useSettingsStore.setState({ viewNotifications: {} }); });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

for (const phone of [false, true]) {
  it(`picks where a view notifies on the ${phone ? 'phone' : 'computer'}`, () => {
    if (phone) vi.stubEnv('ARIA_PHONE', 'true');
    render(<NotificationSettings accounts={[]} />);
    expect(loadViews).toHaveBeenCalled();
    expect([...pick('Bills').options].map(o => o.textContent)).toEqual(['Both', 'Desktop', 'Mobile', 'None']);
    expect(pick('Bills').value).toBe('both');
    fireEvent.change(pick('Bills'), { target: { value: 'desktop' } });
    expect(places()).toEqual({ v1: 'desktop' });
    expect(pick('Bills').value).toBe('desktop');
    expect(pick('News').value).toBe('both');
    fireEvent.change(pick('Bills'), { target: { value: 'both' } });
    expect(places()).toEqual({ v1: 'both' });
  });
}

it('drops a saved place it does not know', () => {
  expect(_mergePersistedSettings({ viewNotifications: { v1: 'none', v2: 'loud', v3: 1 } }, useSettingsStore.getState()).viewNotifications).toEqual({ v1: 'none' });
});
