// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { WorkspaceSettings } from '../WorkspaceSettings';
import { useSettingsStore } from '../../../stores/settingsStore';

beforeEach(() => useSettingsStore.setState({ viewStyle: 'list', layoutMode: 'three-column', sidebarStyle: 'list', emailListStyle: 'compact' }));
afterEach(cleanup);

describe('workspace choices', () => {
  it('applies each layout choice and exposes the current selection', () => {
    render(<WorkspaceSettings windowIsNarrow={false} />);
    const below = screen.getByRole('button', { name: /Below the list/ });
    fireEvent.click(below);
    expect(useSettingsStore.getState().layoutMode).toBe('two-column');
    expect(below.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /Bubbles/ }));
    fireEvent.click(screen.getByRole('button', { name: /Single line/ }));
    expect(useSettingsStore.getState().sidebarStyle).toBe('tagcloud');
    expect(useSettingsStore.getState().emailListStyle).toBe('default');
  });

  it('offers no reading pane place where the phone decides it: one pane, or a foldable\'s two', () => {
    vi.stubEnv('ARIA_PHONE', 'true');
    document.documentElement.dataset.fold = 'open';
    render(<WorkspaceSettings windowIsNarrow={false} />);
    expect(screen.queryByRole('button', { name: /Below the list/ })).toBeNull();
    cleanup();
    delete document.documentElement.dataset.fold; // a tablet has the choice
    render(<WorkspaceSettings windowIsNarrow={false} />);
    expect(screen.getByRole('button', { name: /Below the list/ })).toBeTruthy();
    vi.unstubAllEnvs();
  });

  it('explains inactive chat settings without discarding the saved email layout', () => {
    render(<WorkspaceSettings windowIsNarrow={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
    const below = screen.getByRole('button', { name: /Below the list/ });
    expect(below.disabled).toBe(true);
    fireEvent.click(below);
    expect(useSettingsStore.getState().layoutMode).toBe('three-column');
    // Once, before the first row it is about: under the last one it was off the screen.
    const [note, ...more] = screen.getAllByText(/Chat uses its own conversation layout/);
    expect(more).toEqual([]);
    expect(note.compareDocumentPosition(below) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(note.compareDocumentPosition(screen.getByRole('button', { name: 'Chat' })) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Email' }));
    expect(below.disabled).toBe(false);
  });

  it('hides All Inboxes, the links and the download progress, and moves the progress', () => {
    useSettingsStore.setState({ sidebarHidden: {}, sidebarProgressAt: 'bottom' });
    render(<WorkspaceSettings windowIsNarrow={false} />);
    for (const key of ['allInboxes', 'links', 'progress']) {
      fireEvent.click(screen.getByTestId(`sidebar-item-${key}`));
      expect(useSettingsStore.getState().sidebarHidden[key], key).toBe(true);
      fireEvent.click(screen.getByTestId(`sidebar-item-${key}`));
    }
    const at = screen.getByRole('group', { name: 'Progress position' });
    fireEvent.click(within(at).getByRole('button', { name: 'Top' }));
    expect(useSettingsStore.getState().sidebarProgressAt).toBe('top');
  });

  it('picks the account group row style, tinted icon by default, with a sample row', () => {
    useSettingsStore.setState({ sidebarGroupStyle: 'tinted' });
    render(<WorkspaceSettings windowIsNarrow={false} />);
    const group = screen.getByRole('group', { name: 'Account group rows' });
    expect(within(group).getByRole('button', { name: 'Colored icon' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(group).getByRole('button', { name: 'Arrow at end' }));
    expect(useSettingsStore.getState().sidebarGroupStyle).toBe('trailing');
    expect(document.querySelector('.sidebar-group-preview [data-group-style="trailing"]')).toBeTruthy();
  });
});
