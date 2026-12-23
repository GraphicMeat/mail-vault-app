// @vitest-environment jsdom
//
// Settings > Diagnostics > Logs: the Standard/Verbose control (Task F2). The
// RPC name and payload come from F1's committed contract (logs.set_verbosity,
// {"verbosity": "standard"|"verbose"}).

import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const daemonCall = vi.fn(() => Promise.resolve({ ok: true }));
vi.mock('../../../services/daemonClient', () => ({
  daemonCall: (...a) => daemonCall(...a),
  DaemonError: class DaemonError extends Error {},
}));

const { LogsSettings } = await import('../LogsSettings');
const { useSettingsStore } = await import('../../../stores/settingsStore');

afterEach(() => { cleanup(); daemonCall.mockClear(); });

describe('LogsSettings verbosity toggle', () => {
  it('defaults to standard selected', () => {
    useSettingsStore.setState({ logVerbosity: 'standard' });
    render(<LogsSettings />);
    expect(screen.getByTestId('log-verbosity-standard').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('log-verbosity-verbose').getAttribute('aria-checked')).toBe('false');
  });

  it('switching to verbose calls logs.set_verbosity and persists it in the store', async () => {
    useSettingsStore.setState({ logVerbosity: 'standard' });
    render(<LogsSettings />);
    fireEvent.click(screen.getByTestId('log-verbosity-verbose'));

    expect(useSettingsStore.getState().logVerbosity).toBe('verbose');
    await waitFor(() => expect(daemonCall).toHaveBeenCalledWith('logs.set_verbosity', { verbosity: 'verbose' }));
  });

  it('switching back to standard calls the RPC with standard', async () => {
    useSettingsStore.setState({ logVerbosity: 'verbose' });
    render(<LogsSettings />);
    fireEvent.click(screen.getByTestId('log-verbosity-standard'));

    expect(useSettingsStore.getState().logVerbosity).toBe('standard');
    await waitFor(() => expect(daemonCall).toHaveBeenCalledWith('logs.set_verbosity', { verbosity: 'standard' }));
  });
});

// The phone's web view has no native question to ask, so Clear did nothing there: the app asks.
describe('Clear', () => {
  it('asks in the app, then clears and reads the log again', async () => {
    const invoke = vi.fn(async command => command === 'read_logs' ? 'a line' : 'Log cleared.');
    window.__TAURI__ = { core: { invoke } };
    window.alert = vi.fn();
    render(<LogsSettings />);
    await screen.findByText('a line');
    fireEvent.click(screen.getByRole('button', { name: /^Clear$/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(invoke).not.toHaveBeenCalledWith('clear_logs');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear log' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('clear_logs'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(invoke.mock.calls.filter(([command]) => command === 'read_logs')).toHaveLength(2);
    delete window.__TAURI__;
  });
});
