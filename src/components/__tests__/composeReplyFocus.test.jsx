// @vitest-environment jsdom
//
// Reply and Reply all used to leave the caret in the To field — a field that
// already has a recipient, so there is nothing useful to type there. New and
// Forward still need To focused (Forward starts with no recipients at all).
// The real @tiptap/react editor runs here (not the usual stub) because the
// fix hinges on TipTap's own onCreate callback, which a stub never fires.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { act, render, screen, cleanup, waitFor, within } from '@testing-library/react';
import { signatureCaretPos } from '../../utils/signatureCaret';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('../../stores/safeStorage', async original => ({ ...(await original()), flushSafeStorage: vi.fn(async () => 0) }));
vi.mock('../../services/transport', async original => (await import('../../test/composePrep')).preparationTransport(await original()));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a) => invoke(...a) }));
// The real RichTextEditor, wrapped just to capture the `editorRef` ComposeModal
// hands it — the same ref object throughout, so `latestEditorRef.current` is
// the live TipTap instance once it exists. Needed to assert the caret's exact
// position (I3); every other test here only needs the DOM the real editor
// draws, not this.
let latestEditorRef = null;
vi.mock('../RichTextEditor', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    RichTextEditor: (props) => {
      latestEditorRef = props.editorRef;
      return React.createElement(actual.RichTextEditor, props);
    },
  };
});
vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))),
    has: () => true,
  });
});
// One component per tag, memoized — the usual inline-Proxy mock (seen in
// composeReplyThreading.test.jsx etc.) hands back a brand new component type
// from every `motion.div` property read, so JSX evaluating it on each render
// unmounts and remounts the whole tree (and any focus with it). Harmless for
// tests that don't check focus; fatal for this one.
vi.mock('framer-motion', () => {
  const cache = new Map();
  const motion = new Proxy({}, {
    get: (_t, tag) => {
      if (!cache.has(tag)) {
        cache.set(tag, React.forwardRef(({ children, initial, animate, exit, ...props }, ref) =>
          React.createElement('div', { ...props, ref }, children)));
      }
      return cache.get(tag);
    },
  });
  return { motion, AnimatePresence: ({ children }) => children };
});
vi.mock('../ContactsPicker', () => ({ ContactsPickerButton: () => null, ContactsAutocomplete: () => null }));
vi.mock('../../services/localDrafts', async () => ({
  resolveDraftsMailbox: vi.fn().mockResolvedValue('Drafts'),
  saveLocalDraft: vi.fn((await import('../../test/draftReply')).savedDraftReply),
  deleteLocalDraft: vi.fn().mockResolvedValue(undefined),
  newDraftUid: () => 1,
  newDraftId: () => "stable-draft",
}));
vi.mock('../../services/workflows/messageMutations', () => ({
  markAnswered: vi.fn().mockResolvedValue(undefined),
  markForwarded: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../services/api', () => ({
  sendStaged: vi.fn(),
  stageOutgoing: vi.fn(),
  appendLocalIndex: vi.fn().mockResolvedValue(undefined),
  ensureSentMailbox: vi.fn().mockResolvedValue('Sent'),
}));
vi.mock('../../services/db', () => ({
  getCachedMailboxes: vi.fn().mockResolvedValue([]),
  saveAccount: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../services/authUtils', () => ({ ensureFreshToken: vi.fn(async (a) => a) }));

const account = { id: 'acct-1', email: 'me@example.test', name: 'Me' };
const mail = {
  accounts: [account],
  activeAccountId: 'acct-1',
  lastSelectedAccountId: 'acct-1',
  activeMailbox: 'INBOX',
  mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' }],
  sentEmails: [],
  emails: [],
  queueSend: vi.fn(),
  updateSortedEmails: vi.fn(),
  loadSentHeaders: vi.fn(),
};
const settings = {
  getSignature: () => '', getDisplayName: () => 'Me', getOrderedAccounts: (accounts) => accounts,
  sendAsAddresses: {}, sendDelay: 0, emailTemplates: [], spellcheckEnabled: true,
  addEmailTemplate: vi.fn(), lastComposeIdentity: null, setLastComposeIdentity: vi.fn(),
};
vi.mock('../../stores/mailStore', () => {
  const hook = vi.fn((selector) => selector(mail));
  hook.getState = () => mail;
  hook.setState = (update) => Object.assign(mail, typeof update === 'function' ? update(mail) : update);
  return { useMailStore: hook };
});
vi.mock('../../stores/accountStore', () => ({ useAccountStore: (selector) => selector(mail) }));
vi.mock('../../stores/settingsStore', () => {
  const hook = vi.fn((selector) => selector(settings));
  hook.getState = () => settings;
  return { useSettingsStore: hook, hasPremiumAccess: () => false, isTrackerBlockingActive: (s) => !!(s || settings).trackerBlockingEnabled };
});

// The original's pane is a read-only ThreadView with its own specs
// (ThreadViewReadOnly, composeQuotedOriginal); this suite's stores are too thin
// to host its body loader.
vi.mock('../email/ThreadView', () => ({ ThreadView: () => null }));

const { ComposeModal } = await import('../ComposeModal');
const { insertImages } = await import('../RichTextEditor');

const parent = {
  uid: 10,
  messageId: '<parent@example.test>',
  subject: 'Quote request',
  from: { address: 'them@example.test', name: 'Them' },
  to: [{ address: 'me@example.test' }],
  date: '2026-09-07T09:00:00Z',
  text: 'How much?',
  flags: ['\\Seen'],
};

beforeEach(() => { invoke.mockReset(); settings.getSignature = () => ''; latestEditorRef = null; });
afterEach(() => cleanup());

const baseProps = { onClose: () => {}, onMinimize: () => {}, onSaveState: () => {} };

describe('compose focus on open', () => {
  it('puts the caret in the body for reply', async () => {
    render(<ComposeModal mode="reply" replyTo={parent} {...baseProps} />);
    const body = await screen.findByTestId('compose-body');
    const editor = await within(body).findByRole('textbox');
    await waitFor(() => expect(document.activeElement).toBe(editor));
  });

  it('puts the caret in the body for reply all', async () => {
    render(<ComposeModal mode="replyAll" replyTo={parent} {...baseProps} />);
    const body = await screen.findByTestId('compose-body');
    const editor = await within(body).findByRole('textbox');
    await waitFor(() => expect(document.activeElement).toBe(editor));
  });

  it('keeps the caret in To for a new message', async () => {
    render(<ComposeModal mode="new" {...baseProps} />);
    const to = await screen.findByTestId('compose-to');
    await waitFor(() => expect(document.activeElement).toBe(to));
  });

  it('keeps the caret in To for a forward, which starts with no recipients', async () => {
    render(<ComposeModal mode="forward" replyTo={parent} {...baseProps} />);
    const to = await screen.findByTestId('compose-to');
    await waitFor(() => expect(document.activeElement).toBe(to));
  });

  // The editor is built after the letter is drawn, and TipTap focuses it a frame later still.
  const frames = () => act(() => new Promise(done => setTimeout(done, 100)));
  it('leaves Subject alone when it is tapped before the editor is there', async () => {
    render(<ComposeModal mode="reply" replyTo={parent} {...baseProps} />);
    const subject = screen.getByTestId('compose-subject');
    act(() => subject.focus());
    await within(screen.getByTestId('compose-body')).findByRole('textbox');
    await frames();
    expect(document.activeElement).toBe(subject);
  });

  it('leaves Subject alone when something lands in the text late', async () => {
    render(<ComposeModal mode="reply" replyTo={parent} {...baseProps} />);
    const editor = await within(await screen.findByTestId('compose-body')).findByRole('textbox');
    await waitFor(() => expect(document.activeElement).toBe(editor));
    await frames();
    act(() => { latestEditorRef.current.commands.insertContent('x'); });
    const subject = screen.getByTestId('compose-subject');
    act(() => subject.focus());
    act(() => insertImages(latestEditorRef.current, [{ src: 'data:image/png;base64,AA==', name: 'a.png' }], null));
    await frames();
    expect(document.activeElement).toBe(subject);
    expect(latestEditorRef.current.getHTML()).toContain('a.png');
  });

  it('lands the caret above the signature, not at the very top of an empty document', async () => {
    settings.getSignature = () => ({ enabled: true, html: '<p>Best,<br>Me</p>' });
    render(<ComposeModal mode="reply" replyTo={parent} {...baseProps} />);
    const body = await screen.findByTestId('compose-body');
    await within(body).findByRole('textbox');

    await waitFor(() => expect(latestEditorRef?.current).toBeTruthy());
    const editor = latestEditorRef.current;
    await waitFor(() => {
      const expected = signatureCaretPos(editor.state.doc);
      expect(expected).not.toBeNull();
      expect(editor.state.selection.from).toBe(expected);
    });
  });
});

// Ruling R14: a recipient or subject field cannot swap its value for filler
// (the user types into it), so privacy mode hides its paint with a class.
describe('compose person fields under privacy mode', () => {
  afterEach(() => vi.restoreAllMocks());
  const fields = () => ['compose-to', 'compose-cc', 'compose-bcc', 'compose-subject'].map(id => screen.queryByTestId(id)).filter(Boolean);

  it('carry mv-private-input while privacy is on, and not when it is off', async () => {
    const { usePrivacyStore } = await import('../../stores/privacyStore');
    vi.spyOn(usePrivacyStore.persist, 'hasHydrated').mockReturnValue(true);
    usePrivacyStore.setState({ enabled: true, peek: false, captureMask: false });
    const view = render(<ComposeModal mode="new" initialData={{ to: 'Joanna Kowalczyk <joanna.k@example.org>', subject: 'Lunch' }} {...baseProps} />);
    await screen.findByTestId('compose-to');
    expect(fields().length).toBeGreaterThanOrEqual(2);
    for (const field of fields()) expect(field.className).toContain('mv-private-input');
    usePrivacyStore.setState({ enabled: false });
    view.rerender(<ComposeModal mode="new" initialData={{ to: 'Joanna Kowalczyk <joanna.k@example.org>', subject: 'Lunch' }} {...baseProps} />);
    for (const field of fields()) expect(field.className).not.toContain('mv-private-input');
  });
});

// The link panel is a portaled <form>, yet React bubbles its keydown and submit
// through Compose's <form>: Enter in the address field was swallowed there, and
// Save sent the message instead of linking the selected text.
describe('the link panel inside compose', () => {
  it('leaves Enter in the address field to the panel and Save links without sending', async () => {
    const { fireEvent, act } = await import('@testing-library/react');
    render(<ComposeModal mode="reply" replyTo={parent} {...baseProps} />);
    await waitFor(() => expect(latestEditorRef?.current).toBeTruthy());
    const editor = latestEditorRef.current;
    act(() => { editor.commands.insertContentAt(1, 'hello '); editor.commands.setTextSelection({ from: 1, to: 6 }); });

    fireEvent.mouseDown(screen.getByTitle('Insert Link'));
    const url = await screen.findByTestId('link-editor-url');
    fireEvent.change(url, { target: { value: 'https://example.com' } });
    expect(fireEvent.keyDown(url, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(url, { key: 'Enter', shiftKey: true })).toBe(true);

    fireEvent.click(screen.getByTestId('link-editor-save'));
    await waitFor(() => expect(editor.getHTML()).toContain('href="https://example.com"'));
    expect(screen.getByTestId('compose-body')).toBeTruthy();
    expect(mail.queueSend).not.toHaveBeenCalled();
  });
});
