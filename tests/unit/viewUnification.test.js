// @vitest-environment jsdom
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';

// Mock framer-motion to avoid animation issues in test
vi.mock('framer-motion', () => ({
  motion: {
    div: React.forwardRef(({ children, ...props }, ref) => React.createElement('div', { ...props, ref }, children)),
  },
  AnimatePresence: ({ children }) => React.createElement(React.Fragment, null, children),
}));

// Mock stores
vi.mock('../../src/stores/settingsStore', () => {
  const state = { actionButtonDisplay: 'icon-only', signatureDisplay: 'smart', dateFormat: 'auto', customDateFormat: '', timeFormat: 'auto' };
  const hook = vi.fn((selector) => selector(state));
  hook.getState = () => state;
  return { useSettingsStore: hook };
});

vi.mock('../../src/stores/mailStore', () => {
  const state = { activeAccountId: 'test', activeMailbox: 'INBOX', archivedEmailIds: new Set(), backedUpKeys: null, serverUids: { uids: new Set(), complete: false } };
  const hook = vi.fn((selector) => selector(state));
  hook.getState = () => state;
  hook.setState = (update) => Object.assign(state, typeof update === 'function' ? update(state) : update);
  hook.subscribe = () => () => {};
  return { useMailStore: hook };
});

vi.mock('../../src/services/senderVerdict', async (importOriginal) => ({
  ...await importOriginal(),
  cachedVerdict: () => undefined,
  verifySender: async () => ({ status: 'none', tooltip: [], issues: [], auth: { spf: null, dkim: null, dmarc: null }, dkim: null }),
}));

vi.mock('../../src/utils/emailParser', () => ({
  getSenderName: (email) => email?.from?.name || email?.from?.address || 'Unknown',
}));

// Mock SenderVerificationBadge
vi.mock('../../src/components/email/EmailHeaderComponent', () => ({
  SenderVerificationBadge: () => null,
}));

const testEmail = {
  uid: 1,
  from: { name: 'Test Sender', address: 'test@example.com' },
  to: [{ name: 'Recipient', address: 'recipient@example.com' }],
  cc: [],
  date: '2026-03-19T10:00:00Z',
  subject: 'Test Subject',
  messageId: '<test@example.com>',
  source: 'server',
  flags: [],
  authenticationResults: '',
};

const noNameEmail = {
  ...testEmail,
  uid: 2,
  from: { address: 'noreply@example.com' },
};

describe('EmailSenderInfo', () => {
  let EmailSenderInfo;

  beforeEach(async () => {
    const mod = await import('../../src/components/email/EmailSenderInfo.jsx');
    EmailSenderInfo = mod.EmailSenderInfo;
  });

  it('renders sender name and email in single variant', () => {
    const { container } = render(
      React.createElement(EmailSenderInfo, {
        email: testEmail,
        variant: 'single',
        expanded: true,
        onToggle: vi.fn(),
        archivedEmailIds: new Set(),
      })
    );
    expect(container.textContent).toContain('Test Sender');
    expect(container.textContent).toContain('test@example.com');
  });

  it('renders sender name and email in thread variant', () => {
    const { container } = render(
      React.createElement(EmailSenderInfo, {
        email: testEmail,
        variant: 'thread',
        expanded: true,
        onToggle: vi.fn(),
        archivedEmailIds: new Set(),
      })
    );
    expect(container.textContent).toContain('Test Sender');
    expect(container.textContent).toContain('test@example.com');
  });

  it('renders clickable avatar in chat variant', () => {
    const onClick = vi.fn();
    const { container } = render(
      React.createElement(EmailSenderInfo, {
        email: testEmail,
        variant: 'chat',
        onAvatarClick: onClick,
        onNameClick: vi.fn(),
      })
    );
    // Chat variant renders a clickable avatar with cursor-pointer
    const avatarDiv = container.querySelector('.cursor-pointer');
    expect(avatarDiv).toBeTruthy();
  });

  it('shows email in name position when no sender name', () => {
    render(
      React.createElement(EmailSenderInfo, {
        email: noNameEmail,
        variant: 'single',
        expanded: false,
        onToggle: vi.fn(),
        archivedEmailIds: new Set(),
      })
    );
    expect(screen.getByText('noreply@example.com')).toBeTruthy();
  });

  // The custody band above the sender line (EmailViewer) is the open message's
  // one statement about where it lives, and it reads the row's derivation.
  // A glyph here could only restate it from `archivedEmailIds` — a uid set —
  // and did so wrongly: "On the server · Not saved to your vault yet" under a
  // band reading "Saved in your vault".
  it.each(['single', 'thread'])('renders no custody glyph beside the sender name (%s)', (variant) => {
    const { container } = render(
      React.createElement(EmailSenderInfo, {
        email: testEmail,
        variant,
        expanded: true,
        onToggle: vi.fn(),
        archivedEmailIds: new Set(),
      })
    );
    // Not vacuous: the header did render, and the test below proves this
    // selector still matches a real glyph.
    expect(container.textContent).toContain('Test Sender');
    expect(container.querySelector('[data-testid="msg-state-icon"]')).toBeNull();
  });

  it('control: the selector the check above uses does match a rendered glyph', async () => {
    const { MessageStateIcon } = await import('../../src/components/email/MessageStateIcon.jsx');
    const { container } = render(
      React.createElement(MessageStateIcon, { email: { uid: 1, isArchived: false } })
    );
    expect(container.querySelector('[data-testid="msg-state-icon"]')).toBeTruthy();
  });

  it('does not define or export SenderBadge', async () => {
    const mod = await import('../../src/components/email/EmailSenderInfo.jsx');
    expect(mod.SenderBadge).toBeUndefined();
  });
});

describe('EmailActionBar', () => {
  let EmailActionBar;
  // A bar left mounted answers the next test's queries too.
  afterEach(cleanup);

  beforeEach(async () => {
    const mod = await import('../../src/components/email/EmailActionBar.jsx');
    EmailActionBar = mod.EmailActionBar;
  });

  it('renders action buttons in single variant', () => {
    const onArchive = vi.fn();
    const onDelete = vi.fn();
    render(
      React.createElement(EmailActionBar, {
        email: testEmail,
        variant: 'single',
        onReply: vi.fn(),
        onReplyAll: vi.fn(),
        onForward: vi.fn(),
        onArchive,
        onDelete,
        onMove: vi.fn(),
        onToggleRead: vi.fn(),
        onOpenInWindow: vi.fn(),
        onViewSource: vi.fn(),
        isArchived: false,
        isRead: true,
        isLocalOnly: false,
        isSentEmail: false,
        singleRecipient: false,
      })
    );
    // In icon-only mode, buttons have aria-labels
    expect(screen.getByLabelText('Reply')).toBeTruthy();
    expect(screen.getByLabelText('Forward')).toBeTruthy();
    for (const [label, handler] of [['Delete', onDelete], ['Archive', onArchive]]) {
      fireEvent.click(screen.getByRole('button', { name: 'Actions for this email' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: label }));
      expect(handler).toHaveBeenCalledWith(testEmail);
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  });

  // Replying to your own sent mail writes to the people you sent it to.
  it('keeps reply buttons on sent emails', () => {
    cleanup();
    const { container } = render(
      React.createElement(EmailActionBar, {
        email: testEmail,
        variant: 'single',
        onReply: vi.fn(),
        onReplyAll: vi.fn(),
        onForward: vi.fn(),
        onArchive: vi.fn(),
        onDelete: vi.fn(),
        isArchived: false,
        isRead: true,
        isLocalOnly: false,
        isSentEmail: true,
        singleRecipient: false,
      })
    );
    const buttons = container.querySelectorAll('button');
    const labels = Array.from(buttons).map(b => b.getAttribute('aria-label')).filter(Boolean);
    expect(labels).toContain('Reply');
    expect(labels).toContain('Reply All');
    expect(labels).toContain('Forward');
  });

  it('respects icon-only display mode', () => {
    render(
      React.createElement(EmailActionBar, {
        email: testEmail,
        variant: 'single',
        onReply: vi.fn(),
        onForward: vi.fn(),
        onDelete: vi.fn(),
        isArchived: false,
        isRead: true,
        isLocalOnly: false,
        isSentEmail: false,
        singleRecipient: true,
      })
    );
    // In icon-only mode, label text should not be visible
    // but aria-labels should exist
    expect(screen.getByLabelText('Reply')).toBeTruthy();
    // The button should not have visible text "Reply" (only aria-label)
    const replyBtn = screen.getByLabelText('Reply');
    expect(replyBtn.querySelector('span')).toBeNull();
  });
});
