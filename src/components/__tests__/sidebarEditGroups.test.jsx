// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SidebarEditPanel } from '../sidebar/SidebarCustomize';

afterEach(cleanup);

const account = (id, label) => ({ id, email: `${id}@example.com`, label, color: '#888', initial: label[0] });
const sections = [
  { name: null, accounts: [account('solo', 'Solo')] },
  { name: 'Work', accounts: [account('w1', 'Studio'), account('w2', 'Agency')] },
  { name: 'Home', accounts: [account('h1', 'Family')] },
];
const panel = onReorder => render(<SidebarEditPanel sections={sections} onMove={() => {}} onReorder={onReorder}
  hidden={{}} onToggleHidden={() => {}} shortcutsAt="top" onShortcutsAt={() => {}} footer onToggleFooter={() => {}} />);

// Customize Sidebar orders groups as Settings > Accounts does: a grip on each group's name, dragged
// (mouse or finger) or moved with its arrow keys. The ungrouped accounts stay first.
it('moves a group with its grip', () => {
  const onReorder = vi.fn();
  panel(onReorder);
  fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder group Work' }), { key: 'ArrowDown' });
  expect(onReorder).toHaveBeenCalledWith(['solo', 'h1', 'w1', 'w2']);
});

it('drags a group before another', () => {
  const onReorder = vi.fn();
  panel(onReorder);
  const groups = [...document.querySelectorAll('[data-group-name]')];
  groups.forEach((group, i) => { group.getBoundingClientRect = () => ({ top: 100 + i * 100, bottom: 180 + i * 100, left: 0, right: 300, height: 80 }); });
  document.querySelector('[data-group-list]').getBoundingClientRect = () => ({ top: 0, bottom: 500, left: 0, right: 300 });
  const grip = screen.getByRole('button', { name: 'Reorder group Home' });
  const at = (type, y) => fireEvent[type](grip, { pointerId: 1, button: 0, isPrimary: true, clientX: 50, clientY: y });
  at('pointerDown', 210);
  at('pointerMove', 120);
  at('pointerUp', 120);
  expect(onReorder).toHaveBeenCalledWith(['solo', 'h1', 'w1', 'w2']);
});

// Privacy mode masks a group's name in its grip's label, as it does on screen.
it('masks the group name in the grip label in privacy mode', async () => {
  const { usePrivacyStore } = await import('../../stores/privacyStore');
  usePrivacyStore.setState({ enabled: true });
  panel(() => {});
  expect(screen.queryByRole('button', { name: 'Reorder group Work' })).toBeNull();
  usePrivacyStore.setState({ enabled: false });
});
