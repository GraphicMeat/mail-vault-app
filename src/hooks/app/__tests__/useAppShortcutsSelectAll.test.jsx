// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../services/api', () => ({
  sendNotification: vi.fn(() => Promise.resolve()),
}));

const { useAppShortcuts } = await import('../useAppShortcuts');
const { listShortcutFirst } = await import('../../emailList/useSelectAll');
const { MailGrid } = await import('../../../ui/workspace/MailGrid');
const { useSettingsStore, DEFAULT_SHORTCUTS } = await import('../../../stores/settingsStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { publishVisibleMail } = await import('../../../utils/visibleMail');

const row = (uid) => ({ uid, subject: 'Message ' + uid, from: { name: 'S', address: 's@example.com' }, flags: [] });
const loaded = [1, 2, 3, 4].map(row);
const shown = loaded.slice(0, 3); // a filter hides the fourth
const picked = () => [...useMailStore.getState().selectedEmailIds].map(String).sort();
const press = (key, target = document.body) => fireEvent.keyDown(target, { key, ctrlKey: true });

const props = {
  setComposeState: vi.fn(), composeState: null, insightsOpen: false, notesOpen: false, contactsOpen: false,
  overlayOpen: false, showSettings: false, showShortcutsModal: false, setShowShortcutsModal: vi.fn(),
  closeInsights: vi.fn(), closeNotes: vi.fn(), closeContacts: vi.fn(), closeSettings: vi.fn(),
  openSettings: vi.fn(), setShowMoveDropdown: vi.fn(), setSnoozeKeys: vi.fn(),
};

function Home() {
  useAppShortcuts(props);
  const selected = useMailStore((s) => s.selectedEmailIds);
  return (
    <div onKeyDownCapture={listShortcutFirst}>
      <MailGrid label="Inbox" rows={shown.map((email) => ({ type: 'email', email }))} rowKey={(i) => 'mail-' + i}
        selKey={(e) => e.uid} selected={selected} eligible={new Map(shown.map((e) => [e.uid, e]))}
        editing={selected.size > 0} monthHeaders={new Set()} openEmail={() => {}}
        select={useMailStore.getState().setEmailsSelected} />
      <input data-testid="search" />
      <input type="checkbox" data-testid="tick" />
    </div>
  );
}

describe('select all and deselect all', () => {
  let release;
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    useSettingsStore.setState({ keyboardShortcuts: { ...DEFAULT_SHORTCUTS }, keyboardShortcutsEnabled: true });
    useMailStore.setState({
      activeAccountId: 'a', activeMailbox: 'INBOX', unifiedInbox: false, emails: loaded, sortedEmails: loaded,
      selectedEmailIds: new Set(), selectedEmailSnapshots: new Map(), bulkSession: null,
    });
    release = publishVisibleMail({ ordered: shown });
    render(<Home />);
  });
  afterEach(() => { cleanup(); release(); vi.unstubAllGlobals(); });

  it('Mod+A ticks the mail the list shows, and again ticks none', () => {
    press('a');
    expect(picked()).toHaveLength(3);
    press('a');
    expect(picked()).toEqual([]);
  });

  it('Mod+A completes a partial selection first', () => {
    useMailStore.getState().setEmailsSelected([shown[1]], true);
    press('a');
    expect(picked()).toHaveLength(3);
  });

  // React Aria's list takes the key for itself while its rows are being ticked, and never deselects.
  it('Mod+A does the same with the focus on a row', () => {
    const focused = () => screen.getAllByTestId('email-row')[0];
    press('a', focused());
    expect(picked()).toHaveLength(3);
    press('a', focused());
    expect(picked()).toEqual([]);
  });

  it('Mod+D ticks none, also from a ticked box, and never selects', () => {
    press('d');
    expect(picked()).toEqual([]);
    press('a');
    press('d', screen.getByTestId('tick'));
    expect(picked()).toEqual([]);
  });

  it('leaves Mod+A to a text field', () => {
    expect(press('a', screen.getByTestId('search'))).toBe(true); // not prevented
    expect(picked()).toEqual([]);
  });

  it('ends a minimized bulk session with its selection, as Escape does', () => {
    press('a');
    useMailStore.setState({ bulkSession: { active: true } });
    press('d');
    expect(useMailStore.getState().bulkSession).toBeNull();
    expect(picked()).toEqual([]);
  });

  it('does nothing where no list is shown', () => {
    release();
    press('a');
    expect(picked()).toEqual([]);
  });
});
