// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { WorkspacePreview } from '../PreferencePreview';
import { useSettingsStore } from '../../../stores/settingsStore';
import '../../../services/workflows/bindStoreActions';

beforeEach(() => useSettingsStore.setState({ accountGroupIcons: {} }));
afterEach(cleanup);

const preview = value => render(<WorkspacePreview setting="sidebarGroupStyle" value={value} label="Group rows" />);

it('the Group rows sample draws the glyph while no group has an icon', () => {
  const { container } = preview('bubble');
  expect(container.querySelector('.sidebar-group-avatar svg')).toBeTruthy();
});
it('the Group rows sample wears the icon of the person\'s first iconed group', () => {
  useSettingsStore.setState({ accountGroupIcons: { work: '💼', home: '🏡' } });
  const { container, unmount } = preview('bubble');
  expect(container.querySelector('.sidebar-group-avatar').textContent).toBe('💼');
  unmount();
  const tinted = preview('tinted');
  expect(tinted.container.querySelector('.sidebar-group-icon').textContent).toBe('💼');
});
