// @vitest-environment jsdom

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within, act } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';
import { pickEmail, emailRows } from '../../../test/pickEmail';

vi.mock('framer-motion', () => ({
  motion: { div: React.forwardRef((props, ref) => React.createElement('div', { ...props, ref })) },
  AnimatePresence: ({ children }) => children,
}));

vi.mock('lucide-react', () => new Proxy({}, {
  get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : (props) => React.createElement('span', { 'data-icon': String(name), ...props })),
  has: () => true,
}));

const mockDaemonCall = vi.fn();
vi.mock('../../../services/daemonClient', () => ({
  daemonCall: (...args) => mockDaemonCall(...args),
  DaemonError: class DaemonError extends Error {},
}));

const { AutoTagSettings } = await import('../AutoTagSettings');
const { useAutoTagStore } = await import('../../../stores/autoTagStore');
const { useTagStore } = await import('../../../stores/tagStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useSettingsStore } = await import('../../../stores/settingsStore');

const RECEIPTS_TAG = { id: 't1', name: 'Receipts', color: '', position: 0, count: 0 };

beforeEach(() => {
  mockDaemonCall.mockReset();
  useAutoTagStore.setState({ rules: [], backfills: {} });
  useTagStore.setState({ tags: [RECEIPTS_TAG], byRow: {} });
  useMailStore.setState({ accounts: [{ id: 'a1', email: 'me@example.test' }], activeAccountId: 'a1' });
  // No Gravatar lookups for the account picker: the daemon calls counted here are the page's own.
  useSettingsStore.setState({ gravatarEnabled: false,
    aiSettings: { enabled: false, provider: 'endpoint', endpointUrl: 'https://ai.x.io/v1', endpointModel: '', endpointConsented: false } });
});

afterEach(cleanup);

describe('AutoTagSettings', () => {
  it('starts a new rule with allowRemote off, and shows no remote-destination copy', () => {
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));

    const toggle = screen.getByTestId('auto-tag-allow-remote');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    // The privacy surface: the destination is only ever named once the
    // toggle is actually on, never as ambient copy beside an off switch.
    expect(screen.queryByTestId('ai-preview-text')).toBeNull();
    expect(screen.queryByText(/This device/)).toBeNull();
  });

  it('asks for an endpoint address before a remote provider can be allowed', () => {
    useSettingsStore.setState({ aiSettings: { enabled: false, provider: 'endpoint', endpointUrl: ' ', endpointModel: '', endpointConsented: false } });
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));
    fireEvent.click(screen.getByTestId('auto-tag-allow-remote'));
    expect(screen.queryByTestId('ai-preview-text')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('Set an endpoint URL in Settings > AI first.');
  });

  it('names the destination before allowRemote can be turned on, and only then', () => {
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));

    fireEvent.click(screen.getByTestId('auto-tag-allow-remote'));
    // Turning it on is not immediate — a confirmation names the destination first.
    expect(screen.getByTestId('ai-preview-text')).toBeTruthy();
    expect(screen.getByText(/https:\/\/ai\.x\.io\/v1/)).toBeTruthy();
    expect(screen.getByTestId('auto-tag-allow-remote').getAttribute('aria-checked')).toBe('false');

    fireEvent.click(screen.getByTestId('ai-preview-confirm'));
    expect(screen.getByTestId('auto-tag-allow-remote').getAttribute('aria-checked')).toBe('true');
  });

  it('turning allowRemote back off clears the provider without any confirmation', () => {
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));
    fireEvent.click(screen.getByTestId('auto-tag-allow-remote'));
    fireEvent.click(screen.getByTestId('ai-preview-confirm'));
    expect(screen.getByTestId('auto-tag-allow-remote').getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByTestId('auto-tag-allow-remote'));
    expect(screen.getByTestId('auto-tag-allow-remote').getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByTestId('ai-preview-text')).toBeNull();
  });

  it('previews without ever calling a write RPC, and renders confidence', async () => {
    mockDaemonCall.mockResolvedValueOnce({
      candidates: [
        { accountId: 'a1', mailbox: 'INBOX', uid: 1, subject: 'Your receipt', matched: true, confidence: 0.92, refused: null },
        { accountId: 'a1', mailbox: 'INBOX', uid: 2, subject: 'Newsletter', matched: false, confidence: null, refused: null },
      ],
    });

    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Receipts' } });
    fireEvent.change(screen.getByLabelText('Rule, in plain English'), { target: { value: 'receipts and invoices' } });

    await fireEvent.click(screen.getByText('Preview'));

    expect(mockDaemonCall).toHaveBeenCalledWith('auto_tags.preview', expect.objectContaining({ accountId: 'a1' }));
    // The only daemon call the whole preview flow makes is auto_tags.preview
    // — nothing that could assign a tag or create/update a rule.
    const calledMethods = mockDaemonCall.mock.calls.map(call => call[0]);
    expect(calledMethods).toEqual(['auto_tags.preview']);

    const results = await screen.findByTestId('auto-tag-preview-results');
    expect(within(results).getByText(/Your receipt/)).toBeTruthy();
    expect(within(results).getByText(/92%/)).toBeTruthy();
    expect(within(results).getByText(/Newsletter/)).toBeTruthy();
  });

  it('clears a preview when the instruction is removed', async () => {
    mockDaemonCall.mockResolvedValueOnce({ candidates: [
      { accountId: 'a1', mailbox: 'INBOX', uid: 1, subject: 'Old match', matched: true, confidence: 0.9 },
    ] });
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));
    const instruction = screen.getByLabelText('Rule, in plain English');
    fireEvent.change(instruction, { target: { value: 'receipts' } });
    fireEvent.click(screen.getByText('Preview'));
    expect(await screen.findByText('Old match')).toBeTruthy();
    fireEvent.change(instruction, { target: { value: '' } });
    await act(async () => {});
    expect(screen.queryByTestId('auto-tag-preview-results')).toBeNull();
    expect(screen.getByText('Preview').closest('button').disabled).toBe(true);
  });

  it('offers loaded senders in Tom Select for From filters', () => {
    useMailStore.setState({ emails: [{ from: { address: 'sender@example.test' } }] });
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));
    fireEvent.click(screen.getByText('Narrow it down (optional)'));
    const address = document.querySelector('select[aria-label="From address"]');
    const domain = document.querySelector('select[aria-label="From domain"]');
    expect(address.tomselect).toBeTruthy();
    expect(domain.tomselect).toBeTruthy();
    expect(address.tomselect.options['sender@example.test']).toBeTruthy();
    expect(domain.tomselect.options['example.test']).toBeTruthy();
  });

  it('chooses the preview account in the account selector', () => {
    useMailStore.setState({ accounts: [
      { id: 'a1', email: 'me@example.test' }, { id: 'a2', email: 'team@example.test' },
    ] });
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));
    expect(emailRows('auto-tag-account')).toEqual([
      { value: 'a1', text: 'me@example.test' }, { value: 'a2', text: 'team@example.test' },
    ]);
    pickEmail('auto-tag-account', 'a2');
    expect(screen.getByTestId('auto-tag-account').dataset.value).toBe('a2');
  });

  it('does not preview a Gmail account against a cloud endpoint, and says why', async () => {
    useMailStore.setState({ accounts: [
      { id: 'a1', email: 'me@gmail.com', authType: 'oauth2', oauth2Provider: 'google', imapHost: 'imap.gmail.com' },
    ], activeAccountId: 'a1' });
    useSettingsStore.setState({ aiSettings: {
      enabled: true, provider: 'endpoint', endpointUrl: 'https://api.openai.com/v1', endpointModel: 'gpt', endpointConsented: true,
    } });
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));
    fireEvent.change(screen.getByLabelText('Rule, in plain English'), { target: { value: 'receipts' } });
    fireEvent.click(screen.getByTestId('auto-tag-allow-remote'));
    fireEvent.click(screen.getByTestId('ai-preview-confirm'));
    mockDaemonCall.mockClear();

    fireEvent.click(screen.getByText('Preview'));

    const results = await screen.findByTestId('auto-tag-preview-results');
    expect(within(results).getByText(/only processed by on-device AI/)).toBeTruthy();
    expect(mockDaemonCall).not.toHaveBeenCalled();
  });

  it('shows the daemon refusal as the catalog text, not its raw code', async () => {
    mockDaemonCall.mockRejectedValueOnce(new Error('E_GOOGLE_MAIL_ON_DEVICE_ONLY: Gmail messages are only processed by on-device AI. Choose Apple Intelligence, the downloaded model, or a local Ollama in Settings.'));
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));
    fireEvent.change(screen.getByLabelText('Rule, in plain English'), { target: { value: 'receipts' } });
    fireEvent.click(screen.getByText('Preview'));

    const results = await screen.findByTestId('auto-tag-preview-results');
    expect(within(results).getByText(/only processed by on-device AI/)).toBeTruthy();
    expect(within(results).queryByText(/E_GOOGLE_MAIL/)).toBeNull();
  });

  it('previews a rule without the remote toggle on the daemon\'s on-device default, not on the GGUF alone', async () => {
    useSettingsStore.setState({ aiSettings: { enabled: true, provider: 'appleFm', endpointUrl: '', endpointModel: '', endpointConsented: false } });
    mockDaemonCall.mockResolvedValueOnce({ candidates: [] });
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));
    fireEvent.change(screen.getByLabelText('Rule, in plain English'), { target: { value: 'receipts' } });

    fireEvent.click(screen.getByText('Preview'));

    await screen.findByTestId('auto-tag-preview-results');
    expect(mockDaemonCall).toHaveBeenCalledWith('auto_tags.preview', expect.objectContaining({ provider: null }));
  });

  it('says what to do when this computer has no on-device AI', async () => {
    mockDaemonCall.mockRejectedValueOnce(new Error('E_NO_ON_DEVICE_MODEL: no on-device AI is available'));
    render(<AutoTagSettings />);
    fireEvent.click(screen.getByText('New rule'));
    fireEvent.change(screen.getByLabelText('Rule, in plain English'), { target: { value: 'receipts' } });
    fireEvent.click(screen.getByText('Preview'));

    const results = await screen.findByTestId('auto-tag-preview-results');
    expect(within(results).getByText(/Turn on Apple Intelligence on a Mac that has it, or allow a remote AI provider/)).toBeTruthy();
    expect(within(results).queryByText(/E_NO_ON_DEVICE/)).toBeNull();
  });
});

describe('AutoTagSettings, local labels', () => {
  it('lists the local labels with their delete buttons, moved here from Quick actions', () => {
    const deleteTag = vi.fn(async () => {});
    useTagStore.setState({ tags: [RECEIPTS_TAG], byRow: {}, deleteTag });
    render(<AutoTagSettings />);
    const list = document.querySelector('.quick-actions-label-list');
    expect(list).not.toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: /Receipts/ }));
    expect(deleteTag).toHaveBeenCalledWith('t1');
  });

  // The switch sent the editor's blanks (`hasAttachments: ''`), which the daemon refuses, silently.
  it('the switch in the list saves the rule as the daemon takes it', async () => {
    const rule = { id: 'r1', name: 'Receipts', instruction: 'receipts', constraints: { fromDomain: 'shop.test', hasAttachments: null, olderThanDays: null },
      tagId: 't1', inboxAction: 'keep', minConfidence: 0.7, allowRemote: false, provider: null, enabled: false };
    useAutoTagStore.setState({ rules: [rule] });
    mockDaemonCall.mockResolvedValue({ ...rule, enabled: true });
    render(<AutoTagSettings />);
    await act(async () => { fireEvent.click(screen.getByTestId('auto-tag-enabled-r1')); });
    expect(mockDaemonCall).toHaveBeenCalledWith('auto_tags.update', { id: 'r1', rule: expect.objectContaining({ enabled: true, constraints: { fromDomain: 'shop.test' } }) });
  });

  it('on the phone says rules need the AI endpoint, not that they run on this Mac', async () => {
    vi.stubEnv('ARIA_PHONE', 'true');
    mockDaemonCall.mockRejectedValue(new Error('AI_NOT_CONFIGURED'));
    try {
      render(<AutoTagSettings />);
      expect(screen.getByText(/On the phone a rule runs on the AI endpoint/)).toBeTruthy();
      expect(screen.queryByText(/on this Mac/)).toBeNull();
      fireEvent.click(screen.getByText('New rule'));
      fireEvent.change(document.querySelector('textarea'), { target: { value: 'Receipts' } });
      await act(async () => { fireEvent.click(screen.getByText('Preview')); });
      expect(screen.getByText('Set an endpoint URL in Settings > AI first.')).toBeTruthy();
    } finally { vi.unstubAllEnvs(); }
  });
});
