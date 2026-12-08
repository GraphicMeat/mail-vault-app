// @vitest-environment jsdom
// Same harness as EmailViewerFrameHandlers.test.jsx.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../../services/workflows/bindStoreActions';

const { stageFile, startFileDrag } = vi.hoisted(() => ({
  stageFile: vi.fn(async () => '/cache/mailvault-export/chart.png'),
  startFileDrag: vi.fn(async () => {}),
}));
vi.mock('../../services/export/exportSaver', async (importOriginal) => ({ ...(await importOriginal()), stageFile }));
vi.mock('../../services/fileDrag', () => ({
  DRAG_FALLBACK_PNG: 'data:image/png;base64,FALLBACK', startFileDrag,
}));

const { autosized } = vi.hoisted(() => ({ autosized: [] }));
vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: options => ({
  scrollToIndex: vi.fn(), measure: vi.fn(), measureElement: vi.fn(), getTotalSize: () => 700,
  getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, key: options.getItemKey(index), start: 0 })),
}) }));
vi.mock('../../hooks/useChatBodyLoader', async () => {
  const { emailKey } = await import('../../stores/slices/unifiedHelpers');
  return { emailKey, useChatBodyLoader: emails => ({
    bodiesMapRef: { current: new Map(emails.map(email => [emailKey(email), { status: 'loaded', email }])) },
    registerListener: () => () => {},
  }) };
});
vi.mock('../../utils/emailIframeTemplate', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, attachEmailIframeAutoSize: (frame, ...rest) => { autosized.push(frame); return actual.attachEmailIframeAutoSize(frame, ...rest); } };
});
vi.mock('../../services/bodyScan', async (orig) => {
  const { stubBodyScan } = await import('../../test/bodyScan');
  return stubBodyScan(orig);
});
vi.mock('../../services/db', async (importOriginal) => ({
  ...(await importOriginal()),
  getVerifiedRawSource: async () => ({ b64: btoa('Subject: raw bytes'), error: null }),
}));
vi.mock('../email/EmailActionBar', () => ({ EmailActionBar: p => (p.onKeep
  ? <button data-testid="bar-keep" aria-pressed={!!p.isKept} onClick={() => p.onKeep(p.email)}>keep</button>
  : null) }));

const { useMailStore } = await import('../../stores/mailStore');
const { useThemeStore } = await import('../../stores/themeStore');
const { useSettingsStore } = await import('../../stores/settingsStore');
const { useSearchStore } = await import('../../stores/searchStore');
const { EmailViewer } = await import('../EmailViewer');
const { useKeepStore } = await import('../../stores/keepStore');

const mail = (uid) => ({
  uid, _accountId: 'acct-1', _mailbox: 'INBOX', subject: `S${uid}`, messageId: `<m${uid}@x>`,
  from: { name: 'A', address: 'a@example.test' }, to: [{ address: 'me@example.test' }],
  html: `<p>Body ${uid}</p>`, text: `Body ${uid}`, attachments: [], flags: ['\\Seen'], date: '2026-10-01',
});

function show(email) {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  useThemeStore.setState({ palette: 'graphite', theme: 'light' });
  useSettingsStore.setState({
    emailViewerTheme: 'system', linkSafetyEnabled: true, linkSafetyClickConfirm: true,
    threadReaderLayout: 'timeline', signatureDisplay: 'smart', emailRenderer: 'web',
  });
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'me@example.test' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', mailboxScope: null,
    selectedEmail: email, selectedThread: null, loadingEmail: false, selectedEmailSource: 'server',
    emails: [email], sortedEmails: [email], savedEmailIds: new Set(), archivedEmailIds: new Set(),
  });
  return render(<EmailViewer />);
}

afterEach(() => { cleanup(); useKeepStore.setState({ items: [] }); vi.unstubAllGlobals(); });

describe('EmailViewer keep', () => {
  it("the single reader keeps its message from the action list, with no second toggle in the header", () => {
    show(mail(1));
    expect(screen.queryByTestId('keep-toggle')).toBeNull();
    fireEvent.click(screen.getByTestId('bar-keep'));
    expect(useKeepStore.getState().items).toMatchObject([
      { accountId: 'acct-1', mailbox: 'INBOX', uid: 1, subject: 'S1', sender: { address: 'a@example.test' } },
    ]);
    expect(screen.getByTestId('bar-keep').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('bar-keep'));
    expect(useKeepStore.getState().items).toEqual([]);
  });
});
