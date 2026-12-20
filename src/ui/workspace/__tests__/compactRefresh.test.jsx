// @vitest-environment jsdom
import React from 'react';
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useMailStore } from '../../../stores/mailStore';

// jsdom has no CSS.escape; React Aria asks for it.
globalThis.CSS ??= {};
globalThis.CSS.escape ??= (value) => String(value);

vi.mock('../useNarrow', () => ({ useNarrow: () => true, useFoldSplit: () => false, useFoldable: () => false }));
import { ResponsiveNavigation } from '../ResponsiveNavigation';

// The phone's top-bar refresh turns while a refresh runs, as the sidebar's does.
it('turns the phone refresh button while a refresh runs', () => {
  useMailStore.setState({ manualRefreshSpinning: true });
  render(<ResponsiveNavigation><div onCompose={() => {}} onOpenSettings={() => {}} /></ResponsiveNavigation>);
  expect(screen.getByRole('button', { name: 'Refresh emails' }).querySelector('svg').getAttribute('class')).toMatch(/animate-spin/);
});
