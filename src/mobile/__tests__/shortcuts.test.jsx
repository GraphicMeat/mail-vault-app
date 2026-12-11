// @vitest-environment jsdom
// Desktop's keyboard shortcuts on the phone (an iPad keyboard): the same bindings, sequences
// ("g i") and combos ("Meta+,"), never while typing (Escape aside); and the list of them
// (ShortcutsSheet.jsx).
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

const { shortcutMatcher, PHONE_SHORTCUTS, useShortcuts } = await import('../shortcuts.js');
const { default: ShortcutsSheet } = await import('../ShortcutsSheet.jsx');
const { t } = await import('../i18n.js');

afterEach(cleanup);

const key = (k, mods = {}) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });

describe('shortcutMatcher', () => {
  it('single keys, sequences and combos', () => {
    let now = 0;
    const match = shortcutMatcher(() => now);
    expect(match(key('c'))).toBe('compose');
    expect(match(key('g'))).toBe(null);
    expect(match(key('i'))).toBe('goToInbox');
    expect(match(key(',', { metaKey: true }))).toBe('openSettings');
    expect(match(key('?', { shiftKey: true }))).toBe('showShortcuts');
    // A sequence left too long starts over.
    match(key('g'));
    now = 5000;
    expect(match(key('s'))).toBe('toggleStar');
  });

  it('only the actions the phone runs', () => {
    expect(PHONE_SHORTCUTS).not.toContain('archive');
    expect(PHONE_SHORTCUTS).toContain('reply');
  });
});

function Probe({ onAction }) {
  useShortcuts(onAction);
  return <input aria-label="field" />;
}

describe('useShortcuts', () => {
  it('fires on the page, not while typing, except Escape', () => {
    const onAction = vi.fn();
    render(<Probe onAction={onAction} />);
    fireEvent.keyDown(document.body, { key: 'c' });
    expect(onAction).toHaveBeenLastCalledWith('compose');
    const field = screen.getByLabelText('field');
    fireEvent.keyDown(field, { key: 'r' });
    expect(onAction).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(onAction).toHaveBeenLastCalledWith('escape');
  });
});

describe('ShortcutsSheet', () => {
  it('lists the bindings under desktop titles', () => {
    render(<ShortcutsSheet onClose={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: t('shortcuts.keyboardShortcuts') })).toBeTruthy();
    expect(screen.getByText(t('settings.shortcuts.goInbox'))).toBeTruthy();
    expect(screen.getAllByText('g').length).toBeGreaterThan(0);
  });
});
