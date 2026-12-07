// @vitest-environment jsdom
//
// A detached compose window has no native title bar: its header is the drag
// region and makes room for the macOS traffic lights.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, waitFor, fireEvent, act, within } from '@testing-library/react';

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
  RichTextEditor: ({ content, onUpdate }) => React.createElement('textarea', { 'data-testid': 'editor-stub', value: content || '', onChange: e => onUpdate(e.target.value) }),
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
vi.mock('../../services/db', () => ({ getCachedMailboxes: vi.fn().mockResolvedValue([]) }));
vi.mock('../../services/authUtils', () => ({ ensureFreshToken: vi.fn(async (a) => a) }));
vi.mock('../email/ThreadView', () => ({ ThreadView: () => null }));

const account = { id: 'acct-1', email: 'me@example.test', name: 'Me' };
const queueSend = vi.fn();
const mail = {
  accounts: [account],
  activeAccountId: 'acct-1',
  lastSelectedAccountId: 'acct-1',
  activeMailbox: 'INBOX',
  mailboxes: [],
  queueSend: (...a) => queueSend(...a),
};
const settings = {
  getSignature: () => '', getDisplayName: () => 'Me', getOrderedAccounts: (accounts) => accounts,
  sendAsAddresses: {}, sendDelay: 0, emailTemplates: [], spellcheckEnabled: true,
  addEmailTemplate: vi.fn(), lastComposeIdentity: null, setLastComposeIdentity: vi.fn(),
  attachmentReminder: true,
};
const premium = { on: true };
const settingListeners = new Set();
const accountListeners = new Set();
vi.mock('../../stores/mailStore', () => {
  const hook = vi.fn((selector) => selector(mail));
  hook.getState = () => mail;
  hook.setState = vi.fn();
  hook.subscribe = callback => { accountListeners.add(callback); return () => accountListeners.delete(callback); };
  return { useMailStore: hook };
});
vi.mock('../../stores/accountStore', () => ({ useAccountStore: (selector) => selector(mail) }));
vi.mock('../../stores/settingsStore', () => {
  const hook = vi.fn((selector) => selector(settings));
  hook.getState = () => settings;
  hook.subscribe = callback => { settingListeners.add(callback); return () => settingListeners.delete(callback); };
  return {
    useSettingsStore: hook,
    hasPremiumAccess: () => premium.on,
    isTrackerBlockingActive: () => false,
  };
});

const { checkCompose } = vi.hoisted(() => ({ checkCompose: vi.fn() }));
vi.mock('../../services/composePrep', async original => ({ ...(await original()), checkCompose }));
const { checkDemoCompose } = await import('../../demo/composePrep');
const { ComposeModal } = await import('../ComposeModal');

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const header = () => screen.getByRole('heading', { level: 2 }).parentElement;

describe('compose title bar', () => {
  it('drags the detached window by its header, which leaves room for the traffic lights', () => {
    render(<ComposeModal detached mode="new" initialData={{ to: '', subject: '', body: '' }}
      onClose={() => {}} onMinimize={() => {}} onSaveState={() => {}} />);
    expect(header().hasAttribute('data-tauri-drag-region')).toBe(true);
    expect(header().hasAttribute('data-window-titlebar')).toBe(true);
  });

  it('does not drag the main window from a compose modal inside it', () => {
    render(<ComposeModal mode="new" initialData={{ to: '', subject: '', body: '' }}
      onClose={() => {}} onMinimize={() => {}} onSaveState={() => {}} />);
    expect(header().hasAttribute('data-tauri-drag-region')).toBe(false);
    expect(header().hasAttribute('data-window-titlebar')).toBe(false);
  });
});
