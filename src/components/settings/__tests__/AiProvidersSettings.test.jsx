// @vitest-environment jsdom

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';

vi.mock('framer-motion', () => ({
  motion: { div: React.forwardRef((props, ref) => React.createElement('div', { ...props, ref })) },
  AnimatePresence: ({ children }) => children,
}));
vi.mock('lucide-react', () => new Proxy({}, {
  get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : (props) => React.createElement('span', { 'data-icon': String(name), ...props })),
  has: () => true,
}));
vi.mock('../../../services/daemonClient', () => ({ daemonCall: vi.fn(), DaemonError: class DaemonError extends Error {} }));

const { daemonCall } = await import('../../../services/daemonClient');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { AiProvidersSettings } = await import('../AiProvidersSettings');

const SETTINGS = { enabled: true, provider: 'endpoint', endpointUrl: 'https://api.openai.com/v1', endpointModel: 'gpt', endpointConsented: true, skipPreview: true };

beforeEach(() => {
  daemonCall.mockReset();
  daemonCall.mockResolvedValue({ text: 'Got it.' });
  useSettingsStore.setState({ aiSettings: SETTINGS });
});
afterEach(cleanup);

describe('AiProvidersSettings', () => {
  it('says Gmail accounts always use on-device AI, next to the provider choice', () => {
    render(<AiProvidersSettings />);
    expect(screen.getByTestId('ai-settings-google-on-device').textContent).toBe('Gmail accounts always use on-device AI.');
  });

  it('sends the connection test to a cloud endpoint as a prompt that holds no mail', async () => {
    render(<AiProvidersSettings />);
    fireEvent.click(screen.getByText('Send test message'));
    await waitFor(() => expect(daemonCall).toHaveBeenCalledWith('ai.generate', expect.objectContaining({ noMailContent: true })));
    const [, params] = daemonCall.mock.calls.find(([method]) => method === 'ai.generate');
    expect(params.accountIds).toBeUndefined();
    expect(params.provider).toMatchObject({ type: 'endpoint', url: 'https://api.openai.com/v1' });
  });

  // The phone has no on-device model: choosing one said "This device" while the engine used the endpoint.
  it('on the phone offers only the endpoint, says so for Gmail, and words a failed test', async () => {
    vi.stubEnv('ARIA_PHONE', 'true');
    try {
      render(<AiProvidersSettings />);
      expect(screen.queryByText('Local model (on-device)')).toBeNull();
      expect(screen.queryByText('Apple Intelligence (on-device)')).toBeNull();
      expect(screen.getByTestId('ai-settings-google-on-device').textContent).toBe('Gmail messages are never sent to a network AI endpoint from the phone, only to one running on this phone.');
      daemonCall.mockRejectedValue(new Error('AI_FAILED'));
      fireEvent.click(screen.getByText('Send test message'));
      await screen.findByText("Couldn't generate a suggestion");
    } finally { vi.unstubAllEnvs(); }
  });
});
