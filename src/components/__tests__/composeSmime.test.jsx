// @vitest-environment jsdom
//
// S/MIME in compose: Sign and Encrypt show once a certificate for the sender's
// address is imported, travel with the send (`_smime`), and a message that
// cannot be protected as asked does not go out.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

vi.mock('../../stores/safeStorage', async original => ({ ...(await original()), flushSafeStorage: vi.fn(async () => 0) }));
vi.mock('../../services/transport', async original => (await import('../../test/composePrep')).preparationTransport(await original()));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ getCurrentWebviewWindow: () => ({ label: 'main' }) }));
vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))),
    has: () => true,
  });
});
vi.mock('framer-motion', () => ({
  motion: new Proxy({}, {
    get: () => React.forwardRef(({ children, initial, animate, exit, ...props }, ref) =>
      React.createElement('div', { ...props, ref }, children)),
  }),
  AnimatePresence: ({ children }) => children,
}));
vi.mock('../RichTextEditor', () => ({
  RichTextEditor: ({ placeholder }) => React.createElement('div', { 'data-testid': 'editor-stub' }, placeholder),
  insertImages: vi.fn(),
  textToHtml: (s) => s || '',
  htmlToText: (h) => (h || '').replace(/<\/p>/g, '\n').replace(/<[^>]*>/g, ''),
  inlineComposeSpacing: (h) => h,
}));
// The utils that used to import these from the component read the same stubs.
vi.mock('../../utils/editorHtml', () => ({
  htmlToText: (h) => (h || '').replace(/<\/p>/g, '\n').replace(/<[^>]*>/g, ''),
  inlineComposeSpacing: (h) => h,
}));
vi.mock('../../utils/textToHtml', () => ({ textToHtml: (s) => s || '' }));
vi.mock('../ContactsPicker', () => ({ ContactsPickerButton: () => null, ContactsAutocomplete: () => null }));
vi.mock('../../services/localDrafts', async () => ({
  resolveDraftsMailbox: vi.fn().mockResolvedValue('Drafts'),
  saveLocalDraft: vi.fn((await import('../../test/draftReply')).savedDraftReply),
  deleteLocalDraft: vi.fn().mockResolvedValue(undefined),
  newDraftUid: () => 1,
  newDraftId: () => "stable-draft",
}));
vi.mock('../../services/api', () => ({}));
const smimeCheck = vi.fn();
vi.mock('../../services/smime', () => ({ smimeCheck: (...a) => smimeCheck(...a) }));
vi.mock('../../services/db', () => ({ getCachedMailboxes: vi.fn().mockResolvedValue([]) }));
vi.mock('../../services/authUtils', () => ({ ensureFreshToken: vi.fn(async (a) => a) }));
vi.mock('../email/ThreadView', () => ({ ThreadView: () => null }));

const account = { id: 'acct-1', email: 'me@example.test', name: 'Me' };
const graphAccount = { id: 'acct-g', email: 'me@outlook.test', name: 'Me', oauth2Transport: 'graph' };
const queueSend = vi.fn();
const mail = {
  accounts: [account, graphAccount],
  activeAccountId: 'acct-1',
  lastSelectedAccountId: 'acct-1',
  activeMailbox: 'INBOX',
  mailboxes: [],
  queueSend: (...a) => queueSend(...a),
};
const settings = {
  // No Gravatar lookups: an answer arriving re-renders the From picker and delays Send turning enabled.
  gravatarEnabled: false,
  getSignature: () => '', getDisplayName: () => 'Me', getOrderedAccounts: (accounts) => accounts,
  sendAsAddresses: {}, sendDelay: 0, emailTemplates: [], spellcheckEnabled: true,
  addEmailTemplate: vi.fn(), lastComposeIdentity: null, setLastComposeIdentity: vi.fn(),
  attachmentReminder: true,
};
const premium = { on: true };
vi.mock('../../stores/mailStore', () => {
  const hook = vi.fn((selector) => selector(mail));
  hook.getState = () => mail;
  hook.setState = vi.fn();
  return { useMailStore: hook };
});
vi.mock('../../stores/accountStore', () => ({ useAccountStore: (selector) => selector(mail) }));
vi.mock('../../stores/settingsStore', () => {
  const hook = vi.fn((selector) => selector(settings));
  hook.getState = () => settings;
  return {
    useSettingsStore: hook,
    hasPremiumAccess: () => premium.on,
    isTrackerBlockingActive: () => false,
  };
});

const { ComposeModal } = await import('../ComposeModal');

function open(extra = {}, props = {}) {
  const onClose = vi.fn();
  render(
    <ComposeModal
      mode="new" {...props}
      initialData={{ to: 'them@example.test', subject: 'Quote', body: '<p>Price?</p>', ...extra }}
      onClose={onClose} onMinimize={() => {}} onSaveState={() => {}}
    />,
  );
  return { onClose };
}

const sentSnapshot = () => queueSend.mock.calls.at(-1)?.[0]?.initialData;

beforeEach(() => {
  queueSend.mockClear();
  smimeCheck.mockReset().mockResolvedValue({ canSign: true, canEncrypt: true, missing: [] });
  premium.on = true;
  settings.attachmentReminder = false;
});
afterEach(cleanup);

const pressed = id => screen.getByTestId(id).getAttribute('aria-pressed');

describe('S/MIME in compose', () => {
  it('offers nothing without a certificate for the sender', async () => {
    smimeCheck.mockResolvedValue({ canSign: false, canEncrypt: false, missing: [] });
    open();
    await waitFor(() => expect(smimeCheck).toHaveBeenCalledWith('me@example.test', []));
    expect(screen.queryByTestId('compose-smime-sign')).toBe(null);
  });

  it('sends the choice with the message', async () => {
    open();
    fireEvent.click(await screen.findByTestId('compose-smime-sign'));
    fireEvent.click(screen.getByTestId('compose-smime-encrypt'));
    expect(pressed('compose-smime-sign')).toBe('true');
    await waitFor(() => expect(smimeCheck).toHaveBeenLastCalledWith('me@example.test', ['them@example.test']));
    fireEvent.click(screen.getByTestId('compose-send'));
    await waitFor(() => expect(queueSend).toHaveBeenCalledTimes(1));
    expect(sentSnapshot()._smime).toEqual({ sign: true, encrypt: true });
  });

  it('names who has no certificate and does not send', async () => {
    smimeCheck.mockImplementation(async (_from, to) => ({ canSign: true, canEncrypt: true, missing: to }));
    open();
    fireEvent.click(await screen.findByTestId('compose-smime-encrypt'));
    expect((await screen.findByTestId('compose-smime-problem')).textContent).toContain('them@example.test');
    fireEvent.click(screen.getByTestId('compose-send'));
    await new Promise(done => setTimeout(done, 50));
    expect(queueSend).not.toHaveBeenCalled();
  });

  it('needs a certificate for a Bcc person too, and sends once there is one', async () => {
    open({ bcc: 'quiet@example.test', _smime: { sign: false, encrypt: true } });
    await waitFor(() => expect(smimeCheck).toHaveBeenLastCalledWith('me@example.test', ['them@example.test', 'quiet@example.test']));
    expect(screen.queryByTestId('compose-smime-problem')).toBe(null);
    fireEvent.click(screen.getByTestId('compose-send'));
    await waitFor(() => expect(queueSend).toHaveBeenCalledTimes(1));
    expect(sentSnapshot()).toMatchObject({ bcc: 'quiet@example.test', _smime: { encrypt: true } });
  });

  it('starts an answer to decrypted mail encrypted, and says so when it cannot be', async () => {
    smimeCheck.mockResolvedValue({ canSign: false, canEncrypt: false, missing: [] });
    open({}, { mode: 'reply', replyTo: { uid: 7, from: { address: 'them@example.test' }, smime: { encrypted: 'decrypted', signature: null } } });
    expect((await screen.findByTestId('compose-smime-encrypt')).getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByTestId('compose-smime-problem')).toBeTruthy();
  });
});
