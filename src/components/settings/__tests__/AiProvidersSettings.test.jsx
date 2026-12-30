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

  it.each([['MacIntel', 'endpoint', ['endpoint', 'appleFm']], ['Win32', 'endpoint', ['endpoint']], ['Win32', 'localGguf', ['localGguf', 'endpoint']]])(
    'on %s with %s set it offers only what can work, and what is set', (platform, provider, offered) => {
      const spy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
      try {
        useSettingsStore.setState({ aiSettings: { ...SETTINGS, provider } });
        render(<AiProvidersSettings />);
        expect([...screen.getByRole('combobox').options].map(o => o.value)).toEqual(offered);
      } finally { spy.mockRestore(); }
    });

  // The phone has no on-device model: choosing one said "This device" while the engine used the endpoint.
  it('on the phone offers only the endpoint, says so for Gmail, and words a failed test', async () => {
    vi.stubEnv('ARIA_PHONE', 'true');
    try {
      render(<AiProvidersSettings />);
      expect(screen.queryByText('Local model (on-device)')).toBeNull();
      expect(screen.queryByText('Apple Intelligence (on-device)')).toBeNull();
      // One provider is nothing to choose, whatever the store still names (2026-12-30).
      React.act(() => useSettingsStore.setState(s => ({ aiSettings: { ...s.aiSettings, provider: 'localGguf' } })));
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(screen.queryByText(/stays on this device/)).toBeNull();
      expect(screen.getByLabelText('Endpoint URL')).toBeTruthy();
      expect(screen.getByTestId('ai-settings-google-on-device').textContent).toBe('Gmail messages are never sent to a network AI endpoint from the phone, only to one running on this phone.');
      daemonCall.mockRejectedValue(new Error('AI_FAILED'));
      fireEvent.click(screen.getByText('Send test message'));
      await screen.findByText("Couldn't generate a suggestion");
    } finally { vi.unstubAllEnvs(); }
  });

  it('Check status asks the address itself, and says in words what it found', async () => {
    daemonCall.mockResolvedValue([{ provider: 'endpoint', available: false, reason: 'E_AI_ENDPOINT_UNREACHABLE' }]);
    render(<AiProvidersSettings />);
    fireEvent.click(screen.getByText('Check status'));
    await screen.findByText('No answer from this address');
    expect(daemonCall).toHaveBeenCalledWith('ai.providers', { endpointUrl: 'https://api.openai.com/v1', probe: true });
    daemonCall.mockResolvedValue([{ provider: 'endpoint', available: false, reason: 'not configured' }]);
    fireEvent.click(screen.getByText('Check status'));
    await screen.findByText('Enter the endpoint URL first');
    // Another address is another question.
    fireEvent.change(screen.getByLabelText('Endpoint URL'), { target: { value: 'https://other.example/v1' } });
    expect(screen.queryByText('Enter the endpoint URL first')).toBeNull();
  });

  it('drops the answer of a check whose address was edited meanwhile', async () => {
    let answer;
    daemonCall.mockReturnValue(new Promise((r) => { answer = r; }));
    render(<AiProvidersSettings />);
    fireEvent.click(screen.getByText('Check status'));
    fireEvent.change(screen.getByLabelText('Endpoint URL'), { target: { value: 'https://other.example/v1' } });
    answer([{ provider: 'endpoint', available: true, reason: '' }]);
    await waitFor(() => expect(screen.getByText('Check status').closest('button').disabled).toBe(false));
    expect(screen.queryByText('Available')).toBeNull();
  });

  it.each([
    ['https://api.openai.com/v1', 'endpoint', 'What you send to AI goes to api.openai.com.'],
    ['http://localhost:11434/v1', 'endpoint', 'What you send to AI stays on this device: the endpoint runs on it.'],
    ['', 'endpoint', 'What you send to AI goes to the server you enter below.'],
    ['https://api.openai.com/v1', 'localGguf', 'What you send to AI stays on this device.'],
  ])('says where text goes with %s (%s)', (endpointUrl, provider, words) => {
    useSettingsStore.setState({ aiSettings: { ...SETTINGS, endpointUrl, provider } });
    render(<AiProvidersSettings />);
    expect(screen.getByText(words)).toBeTruthy();
  });

  // Auto Tags rules run with AI features off, on the endpoint set here.
  it('keeps the provider and its endpoint on the page while AI features are off', () => {
    useSettingsStore.setState({ aiSettings: { ...SETTINGS, enabled: false } });
    render(<AiProvidersSettings />);
    expect(screen.getByLabelText('Endpoint URL').value).toBe('https://api.openai.com/v1');
    expect(screen.getByText('Auto Tags rules use this provider even while AI features are off.')).toBeTruthy();
    expect(screen.queryByTestId('ai-settings-skip-preview')).toBeNull();
  });
});
