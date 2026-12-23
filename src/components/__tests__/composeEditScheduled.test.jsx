// @vitest-environment jsdom
//
// Compose as the editor of a scheduled email (ScheduledFolderModal's row
// click), and the recipient's timezone preselected in the schedule panel. The window names the email it is editing, every snapshot it hands
// out still says which row it replaces (minimize, undo, detach and Schedule
// all go through one), and a Schedule the daemon refuses because the row
// already fired is shown as its catalog message with the window left open.
// The schedule panel is Premium: a free user gets a locked panel with the
// way to upgrade and the free send delay, never the picker.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';

const { invoke, sendStaged, stageOutgoing, appendLocalIndex, listen } = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  sendStaged: vi.fn(),
  stageOutgoing: vi.fn(),
  appendLocalIndex: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn(async () => () => {}),
}));

vi.mock('../../stores/safeStorage', async original => ({ ...(await original()), flushSafeStorage: vi.fn(async () => 0) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: (...a) => listen(...a) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a) => invoke(...a) }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ getCurrentWebviewWindow: () => ({ label: 'main' }) }));
// maildir_store/maildir_delete/local_index_remove now route through
// transport.js (Task 2.1); delegate to the same `invoke` mock so
// storedUids() and every existing assertion below still see them.
vi.mock('../../services/transport', async () => (await import('../../test/composePrep')).preparationTransport({ send: (...a) => invoke(...a) }));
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
  RichTextEditor: ({ placeholder }) => React.createElement('div', { className: 'ProseMirror', 'data-testid': 'editor-stub' }, placeholder),
  insertImages: vi.fn(),
  textToHtml: (s) => s || '',
  htmlToText: (h) => (h || '').replace(/<[^>]*>/g, ''),
  inlineComposeSpacing: (h) => h,
}));
// The utils that used to import these from the component read the same stubs.
vi.mock('../../utils/editorHtml', () => ({
  htmlToText: (h) => (h || '').replace(/<[^>]*>/g, ''),
  inlineComposeSpacing: (h) => h,
}));
vi.mock('../../utils/textToHtml', () => ({ textToHtml: (s) => s || '' }));
vi.mock('../ContactsPicker', () => ({ ContactsPickerButton: () => null, ContactsAutocomplete: () => null }));
vi.mock('../../services/localDrafts', async () => ({
  resolveDraftsMailbox: vi.fn().mockResolvedValue('Drafts'),
  saveLocalDraft: vi.fn((await import('../../test/draftReply')).savedDraftReply),
  deleteLocalDraft: vi.fn().mockResolvedValue(undefined),
  cleanupDraftFor: vi.fn().mockResolvedValue({ discarded: true, cleanup: 'complete' }),
  newDraftUid: () => 1,
  newDraftId: () => "stable-draft",
}));
vi.mock('../../services/workflows/messageMutations', () => ({
  markAnswered: vi.fn().mockResolvedValue(undefined),
  markForwarded: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../services/api', () => ({
  sendStaged: (...a) => sendStaged(...a),
  stageOutgoing: (...a) => stageOutgoing(...a),
  appendLocalIndex: (...a) => appendLocalIndex(...a),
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
  activeMailbox: 'Sent',
  mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' }],
  sentEmails: [],
  emails: [],
  totalEmails: 0,
  updateSortedEmails: vi.fn(),
  loadSentHeaders: vi.fn(),
  // Send now, and keep the closure: retryOutbox re-runs this exact function.
  requestSettingsTab: vi.fn(),
  queueSend: (_state, sendFn) => {
    mail._sendFn = sendFn;
    mail._sendError = null;
    mail._inFlight = sendFn().catch((err) => { mail._sendError = err; });
  },
};
const settings = {
  getSignature: () => '', getDisplayName: () => 'Me', getOrderedAccounts: (accounts) => accounts,
  sendAsAddresses: {}, sendDelay: 0, emailTemplates: [], spellcheckEnabled: true,
  addEmailTemplate: vi.fn(), lastComposeIdentity: null, setLastComposeIdentity: vi.fn(),
  billingProfile: { premiumAccess: true },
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
  return { useSettingsStore: hook, hasPremiumAccess: (profile) => !!profile?.premiumAccess, isTrackerBlockingActive: () => false };
});

// ComposeModal imports the read-only ThreadView for a reply's original; this
// suite never shows one, so its module tree stays out.
vi.mock('../email/ThreadView', () => ({ ThreadView: () => null }));

const { ComposeModal } = await import('../ComposeModal');
const { t } = await import('../../i18n');
const { zonedTimeToEpoch } = await import('../../utils/scheduledTime');

const initialData = {
  to: 'you@example.test', cc: '', bcc: '', subject: 'Later', body: '<p>See you then</p>',
  attachments: [],
  _accountId: 'acct-1',
  _baseline: { to: 'you@example.test', subject: 'Later', body: '<p>See you then</p>' },
  _scheduleDraft: { localTime: '2999-01-01T09:00', tz: 'UTC' },
  _editScheduledId: 'row-1',
  _editScheduledRow: { accountId: 'acct-1', localTime: '2026-10-01T09:00', tz: 'Europe/Vilnius' },
};

beforeEach(() => { window.__TAURI__ = { core: { invoke } }; });

it('a letter brought back shows its subject from the first paint', () => {
  const seen = [];
  function Probe() {
    React.useLayoutEffect(() => { seen.push(document.querySelector('[data-testid="compose-subject"]')?.value); }, []);
    return null;
  }
  render(<><ComposeModal initialData={initialData} onClose={vi.fn()} /><Probe /></>);
  expect(seen).toEqual(['Later']);
});
afterEach(() => { cleanup(); delete window.__TAURI__; });

describe('compose editing a scheduled email', () => {
  it('says which scheduled email it is editing, and when that one is set to go', async () => {
    render(<ComposeModal initialData={initialData} onClose={() => {}} onSaveState={() => {}} />);
    const notice = await screen.findByTestId('compose-editing-scheduled');
    expect(notice.textContent).toContain('Europe/Vilnius');
    expect(notice.textContent).toContain('2026');
  });

  it('carries the row it replaces through every snapshot', async () => {
    const snapshotRef = { current: null };
    render(<ComposeModal initialData={initialData} snapshotRef={snapshotRef} onClose={() => {}} onSaveState={() => {}} />);
    await screen.findByTestId('compose-editing-scheduled');
    const snapshot = await snapshotRef.current();
    expect(snapshot._editScheduledId).toBe('row-1');
    expect(snapshot._editScheduledRow).toEqual(initialData._editScheduledRow);
    expect(snapshot._draftUid ?? null).toBeNull();
  });

  it('an ordinary compose carries no scheduled row at all', async () => {
    const snapshotRef = { current: null };
    render(<ComposeModal snapshotRef={snapshotRef} onClose={() => {}} onSaveState={() => {}} />);
    await screen.findByTestId('compose-send');
    expect(screen.queryByTestId('compose-editing-scheduled')).toBeNull();
    const snapshot = await snapshotRef.current();
    expect(snapshot).not.toHaveProperty('_editScheduledId');
    expect(snapshot).not.toHaveProperty('_editScheduledRow');
  });

  it('shows a refused save as its message and keeps the window open', async () => {
    const onClose = vi.fn();
    const onSchedule = vi.fn().mockRejectedValue(
      new Error('E_SCHEDULED_NOT_EDITABLE: This scheduled email is already being sent or is no longer scheduled'),
    );
    render(<ComposeModal initialData={initialData} onClose={onClose} onSchedule={onSchedule} onSaveState={() => {}} />);
    // An edit opens armed at its own time: Send saves over the row.
    expect((await screen.findByTestId('compose-send')).dataset.plan).toBe('at');
    fireEvent.click(screen.getByTestId('compose-send'));

    const error = await screen.findByTestId('compose-error');
    expect(onSchedule).toHaveBeenCalledWith(expect.objectContaining({ _editScheduledId: 'row-1' }));
    // tErr, not the raw daemon string: the E_ code is gone, the sentence stays.
    expect(error.textContent).toBe('This scheduled email is already being sent or is no longer scheduled');
    expect(onClose).not.toHaveBeenCalled();
  });

  // Moved to another From account, the edit cancels its old row before the
  // new one is created (composeSend.js). A create that then fails leaves
  // this window as the only copy, even if nothing in it was typed.
  it('a failed Schedule of an edit moved to another account leaves unsaved work', async () => {
    const onClose = vi.fn();
    const onMinimize = vi.fn();
    const onSchedule = vi.fn().mockRejectedValue(new Error('daemon unavailable'));
    const moved = { ...initialData, _editScheduledRow: { ...initialData._editScheduledRow, accountId: 'acct-other' } };
    render(<ComposeModal initialData={moved} onClose={onClose} onMinimize={onMinimize} onSchedule={onSchedule} onSaveState={() => {}} />);
    fireEvent.click(await screen.findByTestId('compose-send'));
    await screen.findByTestId('compose-error');

    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(onMinimize).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('retains a detached moved-account edit after real cancel succeeds and replacement create fails', async () => {
    const { createComposeWindowOwner } = await import('../../services/composeWindow');
    const { scheduleCompose } = await import('../../services/composeSend');
    const { useScheduledStore } = await import('../../stores/scheduledStore');
    const { saveLocalDraft } = await import('../../services/localDrafts');
    const onClose = vi.fn(), onMinimize = vi.fn(), onDiscard = vi.fn().mockResolvedValue({ discarded: true, cleanup: 'complete' });
    const moved = { ...initialData, _editScheduledRow: { ...initialData._editScheduledRow, accountId: 'acct-other' } };
    expect(moved._draftRevision).toBeUndefined();
    const order = [];
    const original = { cancel: useScheduledStore.getState().cancel, create: useScheduledStore.getState().create };
    useScheduledStore.setState({ cancel: vi.fn(async () => { order.push('cancel'); }), create: vi.fn(async () => { order.push('create'); throw new Error('daemon unavailable'); }) });
    const pending = new Map();
    const open = vi.fn().mockResolvedValue('detached-edit');
    const owner = createComposeWindowOwner({ open, close: vi.fn(), update: vi.fn(), remove: vi.fn(),
      emitTo: async (_label, _channel, message) => {
        const waiter = pending.get(message.requestId);
        if (!waiter) return;
        pending.delete(message.requestId);
        if (message.type === 'error') waiter.reject(new Error(message.payload));
        else waiter.resolve(message.payload);
      },
      acknowledgePreparation: async () => 4,
      checkPreparation: async () => ({ kind: 'ready', settingsVersion: 4, route: { draft: moved._scheduleDraft } }),
      sendContext: () => ({ account, senderSettings: { displayName: 'Me' }, remindAllowed: true }),
      queueSend: (snapshot, _delay, _session, scheduled, context) => {
        expect(scheduled).toBe(true);
        return scheduleCompose({ snapshot, account: context.account, settings: context.settings });
      },
    });
    const handoff = owner.detach({ id: 501, mode: 'new', snapshot: moved });
    await waitFor(() => expect(open).toHaveBeenCalled());
    const token = open.mock.calls[0][0].token;
    const receive = (type, payload, requestId) => owner.receive({ composeId: '501', token, requestId, type, payload });
    receive('ready', null, 'ready'); receive('initialized', null, 'init'); await handoff;
    const request = (type, payload) => new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID(); pending.set(requestId, { resolve, reject }); receive(type, payload, requestId);
    });
    saveLocalDraft.mockClear();
    try {
      render(<ComposeModal detached initialData={moved} onClose={onClose} onMinimize={onMinimize} onDiscard={onDiscard} onSaveState={() => {}}
        prepareSendCheck={payload => request('prepare-settings', { purpose: 'send-check', ...payload }).then(result => result.outcome)}
        finalizeSendCheck={reference => request('schedule', reference).then(result => result?.outcome)} />);
      fireEvent.click(await screen.findByTestId('compose-send'));
      await screen.findByTestId('compose-error');
      expect(order).toEqual(['cancel', 'create']);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      await act(async () => {});
      expect(onDiscard).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      await waitFor(() => expect(onMinimize).toHaveBeenCalled());
      await waitFor(() => expect(saveLocalDraft).toHaveBeenCalled());
    } finally {
      useScheduledStore.setState(original); owner.recover(501);
    }
  });

  // Sent now while its row is due inside the send delay: the row, and its
  // frozen copy, go at hand-off (composeSend.js). Undo and outbox Dismiss
  // reopen compose from that same snapshot, which is then the only copy: it
  // must read as unsaved work, or closing it asks nothing and nothing was
  // ever autosaved to Drafts.
  it('a compose reopened after its row was cancelled at hand-off is unsaved work', async () => {
    const { createComposeSend } = await import('../../services/composeSend');
    const { saveLocalDraft } = await import('../../services/localDrafts');
    saveLocalDraft.mockClear();
    const snapshot = { ...initialData, _editScheduledRow: { accountId: 'acct-1', localTime: '2020-01-01T09:00', tz: 'UTC' } };
    createComposeSend({ snapshot, mode: 'new', replyTo: null, account });
    expect(snapshot._editScheduledId).toBeUndefined();

    const onClose = vi.fn();
    const onMinimize = vi.fn();
    render(<ComposeModal initialData={snapshot} onClose={onClose} onMinimize={onMinimize} onSaveState={() => {}} />);
    await screen.findByTestId('compose-send');
    await waitFor(() => expect(saveLocalDraft).toHaveBeenCalled());
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(onMinimize).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
  });
});

// The picker's zone list and calendar are portaled to body, outside the
// schedule panel's DOM: a click or an Escape inside one used to read as
// "outside the panel" and closed the whole panel under the user.
describe('compose schedule panel with a picker open', () => {
  it('a click in the zone list and its Escape close only the list', async () => {
    render(<ComposeModal initialData={initialData} onClose={() => {}} onSaveState={() => {}} />);
    fireEvent.click(await screen.findByTestId('compose-schedule-toggle'));
    fireEvent.click(screen.getByTestId('compose-schedule-tz'));
    const search = screen.getByTestId('compose-schedule-tz-search');
    fireEvent.mouseDown(search);
    expect(screen.getByTestId('compose-schedule-submit')).toBeTruthy();

    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByTestId('compose-schedule-tz-search')).toBeNull();
    expect(screen.getByTestId('compose-schedule-submit')).toBeTruthy();

    // With the list gone, Escape belongs to the schedule panel again.
    fireEvent.keyDown(screen.getByTestId('compose-schedule-tz'), { key: 'Escape' });
    expect(screen.queryByTestId('compose-schedule-submit')).toBeNull();
  });

  it('the panel is never wider than the room left of its button', async () => {
    render(<ComposeModal initialData={initialData} onClose={() => {}} onSaveState={() => {}} />);
    const toggle = await screen.findByTestId('compose-schedule-toggle');
    // A narrow compose-main, as a reply's context pane leaves it.
    vi.spyOn(screen.getByTestId('compose-main'), 'getBoundingClientRect').mockReturnValue({ left: 100, right: 420 });
    vi.spyOn(toggle.parentElement, 'getBoundingClientRect').mockReturnValue({ left: 380, right: 400 });
    fireEvent.click(toggle);
    const panel = screen.getByTestId('compose-schedule-submit').closest('.absolute');
    expect(panel.style.maxWidth).toBe('292px');
  });
});

// The schedule panel preselects the first To recipient's zone from what the
// daemon knows (`scheduled.suggest_tz`), says where it came from, and never
// overrides a zone picked by hand or the zone of a scheduled email being
// edited. The machine's own zone is whatever the runner has: the zones here
// are chosen so none of the assertions depend on it.
describe('compose timezone suggestion', () => {
  const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const BY_HAND = HERE === 'America/Denver' ? 'Pacific/Auckland' : 'America/Denver';
  const fresh = {
    to: 'Bob Smith <Bob@Example.test>, amy@example.test', cc: '', bcc: '', subject: 'Later', body: '<p>Hi</p>',
    attachments: [], _accountId: 'acct-1',
  };
  // Tokyo's +09:00 read off his last email, with Tokyo also the zone last used for him.
  const TOKYO = { headerOffsetMinutes: 540, headerDateMs: Date.UTC(2026, 6, 14, 3), rememberedTz: 'Asia/Tokyo' };
  let answer;
  const asked = () => invoke.mock.calls.filter(([cmd, args]) => cmd === 'daemon_rpc' && args?.method === 'scheduled.suggest_tz');

  beforeEach(() => {
    answer = Promise.resolve(TOKYO);
    invoke.mockImplementation((cmd, args) => (
      cmd === 'daemon_rpc' && args?.method === 'scheduled.suggest_tz' ? answer : Promise.resolve(undefined)));
  });
  afterEach(() => { invoke.mockReset(); invoke.mockResolvedValue(undefined); });

  const zone = () => screen.getByTestId('compose-schedule-tz').dataset.value;

  it('preselects the zone of their last email and says so', async () => {
    render(<ComposeModal initialData={fresh} onClose={() => {}} onSaveState={() => {}} />);
    fireEvent.click(await screen.findByTestId('compose-schedule-toggle'));
    fireEvent.click(screen.getByTestId('compose-later-tab-at'));
    await waitFor(() => expect(screen.getByTestId('compose-schedule-tz-note').textContent)
      .toBe("Suggested from Bob Smith's last email (UTC+09:00)"));
    expect(zone()).toBe('Asia/Tokyo');
    expect(asked()).toHaveLength(1);
    expect(asked()[0][1].params).toEqual({ address: 'bob@example.test' });
  });

  it('names the zone last used for them when they have never written', async () => {
    answer = Promise.resolve({ headerOffsetMinutes: null, headerDateMs: null, rememberedTz: 'Asia/Tokyo' });
    render(<ComposeModal initialData={{ ...fresh, to: 'bob@example.test' }} onClose={() => {}} onSaveState={() => {}} />);
    fireEvent.click(await screen.findByTestId('compose-schedule-toggle'));
    fireEvent.click(screen.getByTestId('compose-later-tab-at'));
    await waitFor(() => expect(screen.getByTestId('compose-schedule-tz-note').textContent)
      .toBe('Last used for bob@example.test'));
    expect(zone()).toBe('Asia/Tokyo');
  });

  it('keeps a zone picked by hand while the suggestion was still on its way', async () => {
    let arrive;
    answer = new Promise((resolve) => { arrive = resolve; });
    render(<ComposeModal initialData={fresh} onClose={() => {}} onSaveState={() => {}} />);
    fireEvent.click(await screen.findByTestId('compose-schedule-toggle'));
    fireEvent.click(screen.getByTestId('compose-later-tab-at'));
    await waitFor(() => expect(asked()).toHaveLength(1));

    fireEvent.click(screen.getByTestId('compose-schedule-tz'));
    fireEvent.change(screen.getByTestId('compose-schedule-tz-search'), { target: { value: BY_HAND.split('/')[1] } });
    fireEvent.keyDown(screen.getByTestId('compose-schedule-tz-search'), { key: 'Enter' });
    expect(zone()).toBe(BY_HAND);

    await act(async () => { arrive(TOKYO); await answer; await new Promise(r => setTimeout(r, 0)); });
    expect(zone()).toBe(BY_HAND);
    expect(screen.queryByTestId('compose-schedule-tz-note')).toBeNull();
  });

  it('asks nothing when editing a scheduled email: its own zone stands', async () => {
    render(<ComposeModal initialData={initialData} onClose={() => {}} onSaveState={() => {}} />);
    fireEvent.click(await screen.findByTestId('compose-schedule-toggle'));
    await act(async () => { await new Promise(r => setTimeout(r, 400)); });
    expect(asked()).toHaveLength(0);
    expect(zone()).toBe('UTC');
    expect(screen.queryByTestId('compose-schedule-tz-note')).toBeNull();
  });
});

describe('compose schedule panel for a free user', () => {
  const PREMIUM = settings.billingProfile;
  beforeEach(() => { settings.billingProfile = null; mail.requestSettingsTab.mockClear(); invoke.mockClear(); });
  afterEach(() => { settings.billingProfile = PREMIUM; });

  it('shows the locked panel instead of the picker, and the free delay stays', async () => {
    render(<ComposeModal initialData={{ ...initialData, _editScheduledId: undefined, _editScheduledRow: undefined }}
      onClose={() => {}} onSaveState={() => {}} />);
    fireEvent.click(await screen.findByTestId('compose-schedule-toggle'));
    fireEvent.click(screen.getByTestId('compose-later-tab-at'));

    const locked = screen.getByTestId('compose-schedule-locked');
    expect(locked.textContent).toContain('Scheduled Send is part of Premium');
    expect(locked.textContent).toContain('delay sending by up to 5 minutes');
    expect(screen.queryByTestId('compose-schedule-submit')).toBeNull();
    expect(screen.queryByTestId('compose-schedule-tz')).toBeNull();
    fireEvent.click(screen.getByTestId('compose-later-tab-in'));
    expect(screen.getByTestId('compose-later-minutes')).toBeTruthy();
    expect(screen.getByTestId('compose-later-free').textContent).toContain('delay sending by up to 5 minutes');
    fireEvent.click(screen.getByTestId('compose-later-tab-at'));
    // No zone to suggest for a picker that is not there.
    await act(async () => { await new Promise(r => setTimeout(r, 400)); });
    expect(invoke.mock.calls.filter(([, args]) => args?.method === 'scheduled.suggest_tz')).toHaveLength(0);
  });

  it('Upgrade opens Settings on Billing from the main window', async () => {
    render(<ComposeModal initialData={initialData} onClose={() => {}} onSaveState={() => {}} />);
    fireEvent.click(await screen.findByTestId('compose-schedule-toggle'));
    fireEvent.click(screen.getByTestId('compose-schedule-upgrade'));

    expect(mail.requestSettingsTab).toHaveBeenCalledWith('billing');
    expect(screen.queryByTestId('compose-schedule-locked')).toBeNull();
  });

  it('Upgrade goes through onUpgrade from a compose window of its own', async () => {
    const onUpgrade = vi.fn();
    render(<ComposeModal detached initialData={initialData} onUpgrade={onUpgrade} onClose={() => {}} onSaveState={() => {}} />);
    fireEvent.click(await screen.findByTestId('compose-schedule-toggle'));
    fireEvent.click(screen.getByTestId('compose-schedule-upgrade'));

    expect(onUpgrade).toHaveBeenCalledTimes(1);
    expect(mail.requestSettingsTab).not.toHaveBeenCalled();
  });

  it('a subscription that lapses with the picker open swaps it for the locked panel', async () => {
    settings.billingProfile = PREMIUM;
    // A fresh element each time: React skips re-rendering an identical one.
    const ui = () => <ComposeModal initialData={initialData} onClose={() => {}} onSaveState={() => {}} />;
    const { rerender } = render(ui());
    fireEvent.click(await screen.findByTestId('compose-schedule-toggle'));
    expect(screen.getByTestId('compose-schedule-submit')).toBeTruthy();

    settings.billingProfile = null;
    rerender(ui());
    expect(screen.queryByTestId('compose-schedule-submit')).toBeNull();
    expect(screen.getByTestId('compose-schedule-locked')).toBeTruthy();
  });
});

// One Send button, one "Send later" panel: "Send in" hours and minutes or a
// set date and time. Schedule in the panel only arms Send, which then says
// "Schedule send" with the send time written under it.
describe('compose send later', () => {
  const fresh = {
    to: 'you@example.test', cc: '', bcc: '', subject: 'Later', body: '<p>Hi</p>', attachments: [], _accountId: 'acct-1',
  };
  const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const open = async () => fireEvent.click(await screen.findByTestId('compose-schedule-toggle'));
  const type = (id, value) => fireEvent.change(screen.getByTestId(id), { target: { value } });
  const arm = (hours, minutes) => {
    type('compose-later-hours', hours);
    type('compose-later-minutes', minutes);
    fireEvent.click(screen.getByTestId('compose-schedule-submit'));
  };

  it('arms a delay: the panel closes, Send says Schedule send, the time is written below', async () => {
    const onQueueSend = vi.fn().mockResolvedValue(undefined);
    render(<ComposeModal initialData={fresh} onQueueSend={onQueueSend} onClose={() => {}} onSaveState={() => {}} />);
    expect((await screen.findByTestId('compose-send')).textContent).toBe('Send');
    await open();
    expect(screen.getByTestId('compose-later-tab-in').getAttribute('aria-selected')).toBe('true');
    // Nothing to arm at 0h 0m.
    expect(screen.getByTestId('compose-schedule-submit').disabled).toBe(true);
    arm('1', '30');

    expect(screen.queryByTestId('compose-schedule-submit')).toBeNull();
    expect(screen.getByTestId('compose-send').textContent).toBe('Schedule send');
    expect(screen.getByTestId('compose-send-plan').textContent).toMatch(/^Sends in 1 hr 30 mins?, at /);
    // In the footer row, not a line of its own that grows the footer.
    expect(screen.getByTestId('compose-send-plan').closest('.compose-footer')).not.toBeNull();
    expect(onQueueSend).not.toHaveBeenCalled();
  });

  it('a delay past the undo window is a scheduled send at now + delay', async () => {
    const onSchedule = vi.fn().mockResolvedValue(undefined);
    const onQueueSend = vi.fn();
    render(<ComposeModal initialData={fresh} onSchedule={onSchedule} onQueueSend={onQueueSend} onClose={() => {}} onSaveState={() => {}} />);
    await open();
    arm('2', '0');
    const before = Date.now();
    fireEvent.click(screen.getByTestId('compose-send'));

    await waitFor(() => expect(onSchedule).toHaveBeenCalledTimes(1));
    expect(onQueueSend).not.toHaveBeenCalled();
    const { _scheduleDraft: draft } = onSchedule.mock.calls[0][0];
    expect(draft.tz).toBe(HERE);
    const at = zonedTimeToEpoch(draft.localTime, draft.tz);
    expect(at).toBeGreaterThanOrEqual(before + 120 * 60_000);
    expect(at).toBeLessThan(before + 122 * 60_000);
  });

  it('a delay inside the undo window stays an undoable send, in seconds', async () => {
    const onQueueSend = vi.fn().mockResolvedValue(undefined);
    const onSchedule = vi.fn();
    render(<ComposeModal initialData={fresh} onQueueSend={onQueueSend} onSchedule={onSchedule} onClose={() => {}} onSaveState={() => {}} />);
    await open();
    fireEvent.click(screen.getByTestId('compose-later-chip-5'));
    fireEvent.click(screen.getByTestId('compose-schedule-submit'));
    fireEvent.click(screen.getByTestId('compose-send'));

    await waitFor(() => expect(onQueueSend).toHaveBeenCalledTimes(1));
    expect(onQueueSend.mock.calls[0][1]).toBe(300);
    expect(onSchedule).not.toHaveBeenCalled();
  });

  it('never takes more than 24 hours and 0 minutes', async () => {
    render(<ComposeModal initialData={fresh} onClose={() => {}} onSaveState={() => {}} />);
    await open();
    type('compose-later-hours', '30');
    expect(screen.getByTestId('compose-later-hours').value).toBe('24');
    type('compose-later-minutes', '15');
    expect(screen.getByTestId('compose-later-minutes').value).toBe('00');
    fireEvent.click(screen.getByTestId('compose-later-minutes-up'));
    expect(screen.getByTestId('compose-later-minutes').value).toBe('00');
    fireEvent.keyDown(screen.getByTestId('compose-later-minutes'), { key: 'ArrowDown' });
    expect(screen.getByTestId('compose-later-hours').value).toBe('23');
    expect(screen.getByTestId('compose-later-minutes').value).toBe('59');
    type('compose-later-minutes', '75');
    expect(screen.getByTestId('compose-later-minutes').value).toBe('59');
  });

  it('holds a free user to 5 minutes', async () => {
    const PREMIUM = settings.billingProfile;
    settings.billingProfile = null;
    try {
      render(<ComposeModal initialData={fresh} onClose={() => {}} onSaveState={() => {}} />);
      await open();
      type('compose-later-minutes', '45');
      expect(screen.getByTestId('compose-later-minutes').value).toBe('05');
      expect(screen.queryByTestId('compose-later-chip-30')).toBeNull();
      expect(screen.getByTestId('compose-later-free')).toBeTruthy();
    } finally {
      settings.billingProfile = PREMIUM;
    }
  });

  it('the clear button goes back to Send now under the global delay', async () => {
    const onQueueSend = vi.fn().mockResolvedValue(undefined);
    render(<ComposeModal initialData={fresh} onQueueSend={onQueueSend} onClose={() => {}} onSaveState={() => {}} />);
    await open();
    arm('3', '0');
    fireEvent.click(screen.getByTestId('compose-send-plan-clear'));

    expect(screen.queryByTestId('compose-send-plan')).toBeNull();
    expect(screen.getByTestId('compose-send').textContent).toBe('Send');
    fireEvent.click(screen.getByTestId('compose-send'));
    await waitFor(() => expect(onQueueSend).toHaveBeenCalledTimes(1));
    expect(onQueueSend.mock.calls[0][1]).toBeNull();
  });

  it('arms a set time, and refuses it at Send once that time has gone by', async () => {
    const onSchedule = vi.fn();
    const past = { ...fresh, _sendPlan: { kind: 'at' }, _scheduleDraft: { localTime: '2020-01-01T09:00', tz: 'UTC' } };
    render(<ComposeModal initialData={past} onSchedule={onSchedule} onClose={() => {}} onSaveState={() => {}} />);
    expect((await screen.findByTestId('compose-send')).textContent).toBe('Schedule send');
    expect(screen.getByTestId('compose-send-plan').textContent).toMatch(/^Sends .*\(UTC\)$/);
    fireEvent.click(screen.getByTestId('compose-send'));

    expect((await screen.findByTestId('compose-error')).textContent).toBe('Pick a time in the future.');
    expect(onSchedule).not.toHaveBeenCalled();
  });

  it('carries the armed plan through every snapshot', async () => {
    const snapshotRef = { current: null };
    render(<ComposeModal initialData={fresh} snapshotRef={snapshotRef} onClose={() => {}} onSaveState={() => {}} />);
    await open();
    arm('0', '45');
    expect((await snapshotRef.current())._sendPlan).toEqual({ kind: 'in', minutes: 45 });
  });

  it('an edit whose plan was cleared stays on Send now when it reopens', async () => {
    render(<ComposeModal initialData={{ ...initialData, _sendPlan: null }} onClose={() => {}} onSaveState={() => {}} />);
    expect((await screen.findByTestId('compose-send')).dataset.plan).toBe('');
  });

  it('Shift+Enter in the panel fields sends nothing', async () => {
    const onQueueSend = vi.fn();
    render(<ComposeModal initialData={fresh} onQueueSend={onQueueSend} onClose={() => {}} onSaveState={() => {}} />);
    await open();
    fireEvent.keyDown(screen.getByTestId('compose-later-minutes'), { key: 'Enter', shiftKey: true });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(onQueueSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('compose-schedule-submit')).toBeTruthy();
  });

  it('Discard reads as destructive', async () => {
    render(<ComposeModal initialData={fresh} onClose={() => {}} onSaveState={() => {}} />);
    expect((await screen.findByTestId('compose-discard')).className).toContain('text-mail-danger');
  });
});

describe('a draft opened again', () => {
  const title = () => screen.getByRole('dialog').querySelector('h2').textContent;
  it.each([
    ['a reply', { inReplyTo: '<m@x>' }, 'chat.bubble.reply'],
    ['a forward', { _forward: true, _quotedHtml: '<p>Old</p>' }, 'settings.shortcuts.forward'],
    ['a new message', {}, 'compose.newMessage'],
    ['a draft, saved on this device', { _draftId: 'd1', _draftRevision: 3, _draftAcceptedRevision: 3 }, 'compose.draft'],
    ['a draft, from the server', { _draftUid: 7, _draftMailbox: 'Drafts' }, 'compose.draft'],
  ])('is titled as %s', async (_, extra, key) => {
    render(<ComposeModal initialData={{ to: 'you@example.test', cc: '', bcc: '', subject: 'S', body: '<p>B</p>', attachments: [], _accountId: 'acct-1', ...extra }} onClose={() => {}} onSaveState={() => {}} />);
    await screen.findByTestId('compose-send');
    expect(title()).toBe(t(key));
  });
});
