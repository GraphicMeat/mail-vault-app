// @vitest-environment jsdom
// All Inboxes on mobile, as desktop has it: with two or more accounts the folder drawer offers
// every account's inbox as one list, newest first, each row marked with its account's colour. A
// row's actions (open, read, flag, delete, swipe) go to that row's own account and folder, and a
// refresh syncs every account's inbox. While it is open nothing on screen names one account: the
// header's account button and the folder drawer say All Inboxes, the drawer's Drafts and Follow up
// count every account's, and a lapsed sign-in shows for every account in the list. Out of All
// Inboxes, an account's Drafts folder lists that account's local drafts above its messages.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, cleanup, fireEvent, act, waitFor, within } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({
  calls: [], handlers: new Map(), accounts: [], folders: {}, rows: {}, gen: 1, gens: {}, pending: {}, drafts: [], followUps: [],
}));

/** The engine's unified order: (dateMs DESC, uid DESC, accountId DESC). */
function unifiedOrder(a, b) {
  if (a.dateMs !== b.dateMs) return b.dateMs - a.dateMs;
  if (a.uid !== b.uid) return b.uid - a.uid;
  return a.accountId === b.accountId ? 0 : a.accountId < b.accountId ? 1 : -1;
}

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    switch (method) {
      case 'mobile.ping':
        return { engine: 'test', schema: 6 };
      case 'mobile.accounts.list':
        return { accounts: engine.accounts.map((a) => ({ ...a })) };
      case 'mobile.accounts.remove':
        engine.accounts = engine.accounts.filter((a) => a.id !== params.accountId);
        return { removed: true };
      case 'mobile.folders.list':
        return { folders: (engine.folders[params.accountId] || []).map((f) => ({ ...f })) };
      case 'mobile.sync.refresh':
        return { queued: true };
      case 'mobile.actions.pending':
        return { pending: (engine.pending[params.accountId] || []).map((p) => ({ ...p })) };
      case 'mobile.actions.apply':
        return { queued: 1, skipped: [] };
      case 'mobile.drafts.list':
        return engine.drafts.map((d) => ({ ...d }));
      case 'mobile.drafts.get':
        return { cc: '', bcc: '', text: '', attachments: [], ...engine.drafts.find((d) => d.id === params.id) };
      case 'mobile.followup.list':
        return { items: engine.followUps.map((f) => ({ ...f })) };
      case 'mobile.message.body':
        return { html: '<p>Body</p>', text: null, attachments: [], remoteImages: 0, trackers: 0, gone: false };
      case 'mobile.messages.page': {
        if (params.scope === 'allInboxes') {
          expect(params.accountId).toBeUndefined();
          expect(params.folder).toBeUndefined();
          const rows = engine.accounts
            .filter((a) => !params.accountIds || params.accountIds.includes(a.id))
            .flatMap((a) => (engine.rows[`${a.id}/INBOX`] || []).map((r) => ({ ...r, accountId: a.id, folder: 'INBOX' })))
            .sort(unifiedOrder);
          const listGens = Object.fromEntries(engine.accounts.map((a) => [a.id, engine.gens[a.id] ?? 1]));
          return { rows, nextCursor: null, total: rows.length, listGen: engine.gen, listGens };
        }
        const rows = engine.rows[`${params.accountId}/${params.folder}`] || [];
        return { rows, nextCursor: null, total: rows.length, listGen: engine.gen };
      }
      default:
        throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
    }
  }),
  listen: vi.fn((name, handler) => {
    if (!engine.handlers.has(name)) engine.handlers.set(name, new Set());
    engine.handlers.get(name).add(handler);
    return () => engine.handlers.get(name)?.delete(handler);
  }),
  takeNotificationTap: vi.fn(async () => null),
}));
vi.mock('../oauth.js', () => ({ oauthSignIn: vi.fn(), oauthReauth: vi.fn(), cancelOAuth: vi.fn() }));

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
if (!window.PointerEvent) {
  window.PointerEvent = class PointerEvent extends MouseEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.isPrimary = init.isPrimary ?? true;
      this.pointerType = init.pointerType ?? 'touch';
    }
  };
}

const { createMobileStore, ALL_INBOXES, STORAGE_ACCOUNT, STORAGE_FOLDER } = await import('../store.js');
const { default: FolderDrawer } = await import('../FolderDrawer.jsx');
const { default: AccountSwitcher } = await import('../AccountSwitcher.jsx');
const { default: MessageRow } = await import('../MessageRow.jsx');
const { accountColor, ACCOUNT_COLORS } = await import('../accountColor.js');
const { createPageCache, compareKeys } = await import('../messagePages.js');
const { PULL_REST } = await import('../MessageList.jsx');

const emit = (name, payload) => { for (const h of engine.handlers.get(name) || []) h(payload); };
const callsOf = (method) => engine.calls.filter(([m]) => m === method).map(([, p]) => p);
const inbox = (unseen) => ({ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', unseen, total: 10, depth: 0, noselect: false });
const folder = (path) => ({ path, name: path, specialUse: null, unseen: 0, total: 0, depth: 0, noselect: false });
const acct = (id) => ({ id, email: `${id}@example.test`, displayName: id });
const draft = (id, accountId) => ({ id, accountId, to: '', subject: `Draft ${id}`, updatedMs: 1 });
const followUp = (id, accountId) => ({ id, accountId, subject: `Sent ${id}`, recipients: [], sentAt: 1, remindAt: 2, state: 'due', folder: 'Sent', uid: 1, seen: false });
const row = (uid, dateMs, extra = {}) => ({
  uid, dateMs, subject: `Mail ${uid}@${dateMs}`, fromName: 'S', fromAddress: 's@example.test', snippet: '', seen: false, flagged: false, to: [], ...extra,
});

function swipe(el, from, to) {
  fireEvent.pointerDown(el, { pointerId: 1, clientX: from, clientY: 20, button: 0, isPrimary: true });
  fireEvent.pointerMove(el, { pointerId: 1, clientX: from + Math.sign(to - from) * 20, clientY: 21, isPrimary: true });
  fireEvent.pointerMove(el, { pointerId: 1, clientX: to, clientY: 22, isPrimary: true });
  fireEvent.pointerUp(el, { pointerId: 1, clientX: to, clientY: 22, isPrimary: true });
}

beforeEach(() => {
  engine.calls = [];
  engine.handlers = new Map();
  engine.gen = 1;
  engine.gens = {};
  engine.pending = {};
  engine.drafts = [];
  engine.followUps = [];
  engine.accounts = [acct('a1'), acct('a2')];
  engine.folders = { a1: [inbox(3), folder('Sent')], a2: [inbox(4)] };
  // uid 5 lives in both accounts: only the account tells the two apart.
  engine.rows = {
    'a1/INBOX': [row(5, 5000), row(2, 2000, { seen: true })],
    'a2/INBOX': [row(9, 6000), row(5, 3000)],
    'a1/Sent': [row(1, 9000)],
  };
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function unifiedStore() {
  const store = createMobileStore();
  await store.getState().init({ sync: false });
  await store.getState().selectAllInboxes();
  await store.getState().list.ensure(0);
  return store;
}
const keysOf = (list) => Array.from({ length: list.total }, (_, i) => `${list.rowAt(i)?.accountId}:${list.rowAt(i)?.uid}`);

describe('a group\'s inbox', () => {
  it('opens All Inboxes limited to the group\'s accounts, and All Inboxes again opens them all', async () => {
    engine.accounts = [acct('a1'), acct('a2'), acct('a3')];
    engine.folders.a3 = [inbox(0)];
    const store = createMobileStore();
    await store.getState().init({ sync: false });
    store.setState({ prefs: { ...store.getState().prefs, accountGroups: { list: [{ name: 'Work' }], members: { a2: 'Work', a3: 'Work' } } } });
    await store.getState().selectGroup('Work');
    const s = store.getState();
    expect(s.inboxGroup).toBe('Work');
    expect(s.activeFolder).toBe(ALL_INBOXES);
    await s.list.ensure(0);
    expect(callsOf('mobile.messages.page').at(-1)).toMatchObject({ scope: 'allInboxes', accountIds: ['a2', 'a3'] });
    expect(keysOf(s.list)).toEqual(['a2:9', 'a2:5']);
    await store.getState().selectAllInboxes();
    expect(store.getState().inboxGroup).toBe(null);
    await store.getState().list.ensure(0);
    expect(callsOf('mobile.messages.page').at(-1).accountIds).toBeUndefined();
  });
});

describe('All Inboxes store', () => {
  it('lists every inbox merged newest first through the one page RPC', async () => {
    const store = await unifiedStore();
    const s = store.getState();
    expect(s.activeFolder).toBe(ALL_INBOXES);
    // A real account stays in front: compose and drafts keep working.
    expect(s.activeAccountId).toBe('a1');
    expect(keysOf(s.list)).toEqual(['a2:9', 'a1:5', 'a2:5', 'a1:2']);
    expect(callsOf('mobile.messages.page').at(-1)).toEqual({ scope: 'allInboxes', cursor: null, limit: 100, threads: true });
    // The sentinel is never sent as a folder.
    expect(engine.calls.some(([, p]) => p && p.folder === ALL_INBOXES)).toBe(false);
  });

  it('a delete acts on the row\'s own account and hides only that row', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await unifiedStore();
    const { list } = store.getState();
    const target = list.rowAt(2); // a2's uid 5; a1 also has a uid 5
    expect(target).toMatchObject({ accountId: 'a2', uid: 5 });
    store.getState().act('delete', { ...store.getState().placeOf(target), uids: [target.uid] });
    expect(keysOf(list)).toEqual(['a2:9', 'a1:5', 'a1:2']);
    await store.getState().flush();
    expect(callsOf('mobile.actions.apply')).toEqual([{ accountId: 'a2', folder: 'INBOX', uids: [5], kind: 'delete' }]);
  });

  it('read and flag go to the row\'s own account', async () => {
    const store = await unifiedStore();
    const { list } = store.getState();
    const a2 = list.rowAt(0);
    await store.getState().markSeen(a2.accountId, a2.folder, a2);
    await store.getState().act('flag', { ...store.getState().placeOf(list.rowAt(1)), uids: [5] });
    expect(callsOf('mobile.actions.apply')).toEqual([
      { accountId: 'a2', folder: 'INBOX', uids: [9], kind: 'seen' },
      { accountId: 'a1', folder: 'INBOX', uids: [5], kind: 'flag' },
    ]);
  });

  it('refresh syncs every account\'s inbox', async () => {
    const store = await unifiedStore();
    engine.calls = [];
    await store.getState().refresh();
    expect(callsOf('mobile.sync.refresh')).toEqual([{ accountId: 'a1' }, { accountId: 'a2' }]);
  });

  it('new mail in any account\'s inbox reloads the list; another folder does not', async () => {
    const store = await unifiedStore();
    const before = callsOf('mobile.messages.page').length;
    engine.rows['a1/Sent'].unshift(row(3, 9500));
    await act(async () => { emit('mobile.folder.changed', { accountId: 'a1', folder: 'Sent', listGen: 7 }); });
    await store.getState().list.ensure(0);
    expect(callsOf('mobile.messages.page').length).toBe(before);
    engine.rows['a2/INBOX'].unshift(row(10, 8000));
    engine.gen = 2;
    engine.gens.a2 = 2;
    await act(async () => { emit('mobile.folder.changed', { accountId: 'a2', folder: 'INBOX', listGen: 2 }); });
    await store.getState().list.ensure(0);
    expect(keysOf(store.getState().list)[0]).toBe('a2:10');
    // One reload, not a second one when the page comes back with the summed generation.
    expect(callsOf('mobile.messages.page').length).toBe(before + 1);
  });

  it('is remembered for the next launch, and left when fewer than two accounts remain', async () => {
    await unifiedStore();
    expect(JSON.parse(localStorage.getItem(STORAGE_FOLDER))).toEqual({ accountId: 'a1', path: ALL_INBOXES });
    const again = createMobileStore();
    await again.getState().init({ sync: false });
    expect(again.getState().activeFolder).toBe(ALL_INBOXES);

    await again.getState().removeAccount('a2');
    expect(again.getState().activeFolder).toBe('INBOX');
    expect(again.getState().activeAccountId).toBe('a1');

    localStorage.setItem(STORAGE_ACCOUNT, 'a1');
    localStorage.setItem(STORAGE_FOLDER, JSON.stringify({ accountId: 'a1', path: ALL_INBOXES }));
    const single = createMobileStore();
    await single.getState().init({ sync: false });
    expect(single.getState().activeFolder).toBe('INBOX');
  });

  it('counts every account\'s waiting actions, and only the active one\'s once it is left', async () => {
    engine.pending = { a1: [], a2: [{ id: 1 }, { id: 2 }] };
    const store = await unifiedStore();
    await waitFor(() => expect(store.getState().pending).toBe(2));
    engine.pending = { a1: [{ id: 3 }], a2: [{ id: 1 }, { id: 2 }] };
    await store.getState().selectAccount('a1');
    await waitFor(() => expect(store.getState().pending).toBe(1));
    expect(store.getState().activeFolder).not.toBe(ALL_INBOXES);
  });

  it('tells the engine every account is on screen while All Inboxes is open, and narrows it after', async () => {
    const store = createMobileStore();
    await store.getState().init({ sync: true });
    const states = () => callsOf('mobile.app.state');
    expect(states().at(-1)).toEqual({ foreground: true, accountId: 'a1' });

    await store.getState().selectAllInboxes();
    // Every inbox is listed, so every account is live and its mail counts as seen on leaving.
    expect(states().at(-1)).toEqual({ foreground: true, accountId: 'a1', shownAccountIds: ['a1', 'a2'] });

    // Visibility changes carry the same set.
    await store.getState().appState(false);
    expect(states().at(-1)).toEqual({ foreground: false, accountId: 'a1', shownAccountIds: ['a1', 'a2'] });

    // Back on one account's folder: only that account.
    await store.getState().selectFolder('INBOX');
    expect(states().at(-1)).toEqual({ foreground: true, accountId: 'a1' });
  });

  it('an inbox event the list already holds does not reload it', async () => {
    engine.gens = { a1: 4, a2: 9 };
    const store = await unifiedStore();
    const before = callsOf('mobile.messages.page').length;
    // Each inbox's own generation, as the merged page reported it, and an older one: nothing new.
    await act(async () => { emit('mobile.folder.changed', { accountId: 'a1', folder: 'INBOX', listGen: 4 }); });
    await act(async () => { emit('mobile.folder.changed', { accountId: 'a2', folder: 'INBOX', listGen: 8 }); });
    await store.getState().list.ensure(0);
    expect(callsOf('mobile.messages.page').length).toBe(before);
    // The same event twice (a pass and its quick listing) reloads once.
    engine.gens.a1 = 5;
    await act(async () => { emit('mobile.folder.changed', { accountId: 'a1', folder: 'INBOX', listGen: 5 }); });
    await store.getState().list.ensure(0);
    await act(async () => { emit('mobile.folder.changed', { accountId: 'a1', folder: 'INBOX', listGen: 5 }); });
    await store.getState().list.ensure(0);
    expect(callsOf('mobile.messages.page').length).toBe(before + 1);
  });

  it('holds every account\'s drafts and reminders while open, on a restored launch too, and one account\'s once left', async () => {
    engine.drafts = [draft('d1', 'a1'), draft('d2', 'a2')];
    engine.followUps = [followUp('f2', 'a2')];
    const ids = (items) => items.map((x) => x.id).sort();
    const store = await unifiedStore();
    await waitFor(() => expect(ids(store.getState().drafts)).toEqual(['d1', 'd2']));
    await waitFor(() => expect(ids(store.getState().followUps)).toEqual(['f2']));

    const again = createMobileStore();
    await again.getState().init({ sync: false });
    expect(again.getState().activeFolder).toBe(ALL_INBOXES);
    await waitFor(() => expect(ids(again.getState().drafts)).toEqual(['d1', 'd2']));
    await waitFor(() => expect(ids(again.getState().followUps)).toEqual(['f2']));

    await store.getState().selectFolder('INBOX');
    await waitFor(() => expect(ids(store.getState().drafts)).toEqual(['d1']));
    await waitFor(() => expect(store.getState().followUps).toEqual([]));
  });

  it('picking an account in the switcher opens that account, not All Inboxes', async () => {
    const store = await unifiedStore();
    await store.getState().selectAccount('a2');
    expect(store.getState().activeAccountId).toBe('a2');
    expect(store.getState().activeFolder).toBe('INBOX');
  });
});

describe('All Inboxes in the accounts sheet', () => {
  const props = { accounts: [acct('a1'), acct('a2')], activeAccountId: 'a1', unread: { a1: 3, a2: 4 }, onSelect: () => {}, onAdd: () => {}, onClose: () => {} };

  it('sits above every account with every inbox\'s unread count when there are two accounts', () => {
    const onAllInboxes = vi.fn();
    render(<AccountSwitcher {...props} allInboxes={{ unread: 7 }} onAllInboxes={onAllInboxes} />);
    const entries = [...document.querySelectorAll('.mv-acct-list > li')];
    expect(entries[0].querySelector('[data-mv-all-inboxes]')).toBeTruthy();
    expect(entries[0].textContent).toContain(t('sidebar.allInboxes'));
    expect(entries[0].textContent).toContain('7');
    expect(entries[1].textContent).toContain('a1@example.test');
    fireEvent.click(entries[0].querySelector('[data-mv-all-inboxes]'));
    expect(onAllInboxes).toHaveBeenCalledTimes(1);
  });

  it('is checked when open (no account is), and absent without a second account', () => {
    const { unmount } = render(<AccountSwitcher {...props} allInboxesActive allInboxes={{ unread: 0 }} onAllInboxes={() => {}} />);
    const current = [...document.querySelectorAll('[aria-current="true"]')];
    expect(current).toHaveLength(1);
    expect(current[0].hasAttribute('data-mv-all-inboxes')).toBe(true);
    unmount();
    render(<AccountSwitcher {...props} allInboxes={null} onAllInboxes={() => {}} />);
    expect(screen.queryByText(t('sidebar.allInboxes'))).toBeNull();
  });

  it('the folder drawer no longer lists it', () => {
    render(<FolderDrawer account={acct('a1')} folders={[inbox(3)]} activeFolder="INBOX" onSelect={() => {}} onClose={() => {}} allInboxes={{ unread: 7 }} onAllInboxes={() => {}} />);
    expect(screen.queryByText(t('sidebar.allInboxes'))).toBeNull();
  });

  it('offers no remove button next to an account', () => {
    render(<AccountSwitcher {...props} onRemove={() => {}} />);
    expect(document.querySelector('.mv-acct__remove')).toBeNull();
    expect(screen.queryByRole('button', { name: t('mobile.switcher.remove', { email: 'a1@example.test' }) })).toBeNull();
  });
});

describe('account marker', () => {
  it('a unified row shows its account\'s colour; a single-folder row shows none', () => {
    const a = acct('a2');
    const { container, unmount } = render(<MessageRow row={{ ...row(5, 1), accountId: 'a2', folder: 'INBOX' }} index={0} onOpen={() => {}} account={a} />);
    const dot = container.querySelector('.mv-row__acct');
    expect(dot).toBeTruthy();
    expect(dot.getAttribute('aria-label')).toBe('a2@example.test');
    expect(dot.style.backgroundColor).not.toBe('');
    // Desktop's badge: the account's initial on its colour, the letter the switcher's avatar shows.
    expect(dot.textContent).toBe('A');
    unmount();
    const plain = render(<MessageRow row={row(5, 1)} index={0} onOpen={() => {}} />);
    expect(plain.container.querySelector('.mv-row__acct')).toBeNull();
  });

  it('uses desktop\'s colour for the same account', () => {
    // jsdom's import.meta.url is not a file URL: read from the repo root vitest runs in.
    const src = readFileSync(resolve(process.cwd(), 'src/utils/accountAvatar.js'), 'utf8');
    const block = src.slice(src.indexOf('AVATAR_COLORS = ['), src.indexOf('];', src.indexOf('AVATAR_COLORS = [')));
    expect(ACCOUNT_COLORS).toEqual(block.match(/#[0-9a-f]{6}/gi));
    // desktop's hashColor, run on the same address
    const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) { h = ((h << 5) - h) + s.charCodeAt(i); h |= 0; } return ACCOUNT_COLORS[Math.abs(h) % ACCOUNT_COLORS.length]; };
    for (const email of ['a1@example.test', 'rokas@example.test', 'x@y.z']) expect(accountColor({ id: 'i', email })).toBe(hash(email));
    expect(accountColor({ id: 'i', email: 'a@b.c', color: '#123456' })).toBe('#123456');
  });
});

describe('spanning page cache', () => {
  it('orders ties by account like the engine, and hides by account and uid', async () => {
    expect(compareKeys({ dateMs: 1, uid: 5, accountId: 'b' }, { dateMs: 1, uid: 5, accountId: 'a' })).toBeLessThan(0);
    const rows = [{ dateMs: 1, uid: 5, accountId: 'b' }, { dateMs: 1, uid: 5, accountId: 'a' }];
    const c = createPageCache(async () => ({ rows, nextCursor: null, total: 2, listGen: 1 }), 100, { spansAccounts: true });
    await c.ensure(0);
    c.hide([c.keyFor('a', 5)]);
    expect(c.total).toBe(1);
    expect(c.rowAt(0).accountId).toBe('b');
    expect(c.indexOf(c.keyFor('b', 5))).toBe(0);
    expect(c.indexOf(c.keyFor('a', 5))).toBe(-1);
  });
});

describe('All Inboxes in the app', () => {
  let offsetHeight;
  let offsetWidth;
  let storeModule;
  beforeEach(() => {
    offsetHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800);
    offsetWidth = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(375);
  });
  afterEach(() => {
    offsetHeight.mockRestore();
    offsetWidth.mockRestore();
    vi.restoreAllMocks();
  });
  const store = () => storeModule.useMobileStore.getState();

  async function mountUnified() {
    window.history.replaceState({}, '', '/mobile.html');
    vi.resetModules();
    const { default: App } = await import('../App.jsx');
    storeModule = await import('../store.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    render(<App />);
    await waitFor(() => expect(document.querySelector('[data-index="0"][data-loaded="1"]')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: t('mobile.switcher.open', { email: 'a1@example.test' }) }));
    fireEvent.click(document.querySelector('[data-mv-all-inboxes]'));
    await waitFor(() => expect(document.querySelectorAll('.mv-row__acct').length).toBe(4));
  }

  it('lists the merged rows, each with its account\'s marker, under the All Inboxes title', async () => {
    await mountUnified();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('sidebar.allInboxes'));
    const dots = [...document.querySelectorAll('.mv-row__acct')];
    expect(dots.map((d) => d.getAttribute('aria-label'))).toEqual(['a2@example.test', 'a1@example.test', 'a2@example.test', 'a1@example.test']);
    expect(dots[0].style.backgroundColor).toBe(dots[2].style.backgroundColor);
    expect(dots[1].style.backgroundColor).toBe(dots[3].style.backgroundColor);
  });

  it('opening a row reads it in its own account; its toolbar flag goes there too', async () => {
    await mountUnified();
    engine.calls = [];
    fireEvent.click(document.querySelector('[data-index="2"]')); // a2's uid 5
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Mail 5@3000' })).toBeTruthy());
    expect(callsOf('mobile.message.body')[0]).toMatchObject({ accountId: 'a2', folder: 'INBOX', uid: 5 });
    fireEvent.click(screen.getByRole('button', { name: t('mobile.actions.flag') }));
    await waitFor(() => expect(callsOf('mobile.actions.apply').length).toBe(2));
    expect(callsOf('mobile.actions.apply')).toEqual([
      { accountId: 'a2', folder: 'INBOX', uids: [5], kind: 'seen' },
      { accountId: 'a2', folder: 'INBOX', uids: [5], kind: 'flag' },
    ]);
  });

  it('a swipe delete hides that row only and is sent to its own account', async () => {
    await mountUnified();
    engine.calls = [];
    swipe(document.querySelector('[data-index="2"] .mv-row'), 300, 20);
    await waitFor(() => expect(document.querySelectorAll('.mv-row__acct').length).toBe(3));
    await act(async () => { await store().flush(); });
    expect(callsOf('mobile.actions.apply')).toEqual([{ accountId: 'a2', folder: 'INBOX', uids: [5], kind: 'delete' }]);
  });

  it('a viewer delete opens the next merged row, from whichever account it is', async () => {
    await mountUnified();
    fireEvent.click(document.querySelector('[data-index="1"]')); // a1's uid 5
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Mail 5@5000' })).toBeTruthy());
    engine.calls = [];
    fireEvent.click(screen.getByRole('button', { name: t('common.delete') }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Mail 5@3000' })).toBeTruthy());
    expect(callsOf('mobile.actions.apply')).toEqual([{ accountId: 'a2', folder: 'INBOX', uids: [5], kind: 'seen' }]);
    await act(async () => { await store().flush(); });
    expect(callsOf('mobile.actions.apply').at(-1)).toEqual({ accountId: 'a1', folder: 'INBOX', uids: [5], kind: 'delete' });
  });

  it('a single account gets no All Inboxes entry', async () => {
    engine.accounts = [acct('a1')];
    window.history.replaceState({}, '', '/mobile.html');
    vi.resetModules();
    const { default: App } = await import('../App.jsx');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    render(<App />);
    await waitFor(() => expect(document.querySelector('[data-index="0"][data-loaded="1"]')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: t('mobile.switcher.open', { email: 'a1@example.test' }) }));
    expect(screen.getByRole('dialog', { name: t('mobile.switcher.title') })).toBeTruthy();
    expect(screen.queryByText(t('sidebar.allInboxes'))).toBeNull();
    expect(document.querySelector('.mv-row__acct')).toBeNull();
  });

  const syncState = (accountId, state, code) => act(async () => { emit('mobile.sync.state', { accountId, state, ...(code ? { code } : {}) }); });
  const later = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

  it('shows another inbox\'s sync and its failure, not only the account in front', async () => {
    await mountUnified();
    await syncState('a1', 'syncing');
    await syncState('a2', 'syncing');
    expect(screen.getByText(t('mobile.status.checkingMany', { accounts: 2 }))).toBeTruthy();
    // The count is the accounts still being checked, so it goes down as they finish.
    await syncState('a1', 'idle');
    expect(screen.getByText(t('mobile.status.checking'))).toBeTruthy();
    await syncState('a2', 'error', 'NETWORK');
    const chip = screen.getByRole('button', { name: t('mobile.status.failed') });
    expect(chip).toBeTruthy();
    // Retry syncs every inbox again.
    engine.calls = [];
    await act(async () => { fireEvent.click(chip); });
    expect(callsOf('mobile.sync.refresh')).toEqual([{ accountId: 'a1' }, { accountId: 'a2' }]);
    await syncState('a2', 'idle');
    expect(screen.queryByRole('button', { name: t('mobile.status.failed') })).toBeNull();
  });

  it('one spinner at a time: a pull spins only until the header says it is checking', async () => {
    await mountUnified();
    const list = document.querySelector('.mv-list');
    fireEvent.touchStart(list, { touches: [{ clientY: 0 }] });
    fireEvent.touchMove(list, { touches: [{ clientY: 300 }] });
    await act(async () => { fireEvent.touchEnd(list, { touches: [] }); });
    expect(document.querySelector('.mv-pull--busy')).toBeTruthy();
    // The rows make room for the spinner instead of sitting under it.
    expect(list.style.transform).toBe(`translateY(${PULL_REST}px)`);
    await later();
    await syncState('a1', 'syncing');
    // The header's line now says it: the pull's own spinner goes, the rows go back up.
    expect(document.querySelector('.mv-pull--busy')).toBeNull();
    expect(document.querySelectorAll('.mv-pull__spinner, .mv-status-line__spinner')).toHaveLength(1);
    expect(list.style.transform).toBe('');
    await syncState('a1', 'idle');
    await syncState('a2', 'idle');
    expect(document.querySelectorAll('.mv-pull__spinner, .mv-status-line__spinner')).toHaveLength(0);
  });

  it('a pull while the header is already checking says so in a passing notice, with no second spinner, and still asks', async () => {
    await mountUnified();
    await syncState('a1', 'syncing');
    engine.calls = [];
    const list = document.querySelector('.mv-list');
    fireEvent.touchStart(list, { touches: [{ clientY: 0 }] });
    fireEvent.touchMove(list, { touches: [{ clientY: 300 }] });
    await act(async () => { fireEvent.touchEnd(list, { touches: [] }); });
    expect(document.querySelector('.mv-pull--busy')).toBeNull();
    expect(document.querySelectorAll('.mv-pull__spinner, .mv-status-line__spinner')).toHaveLength(1);
    expect(screen.getByText(t('mobile.status.alreadyChecking'))).toBeTruthy();
    // The pass running may be another folder's or account's: the pull still asks for every inbox.
    expect(callsOf('mobile.sync.refresh')).toEqual([{ accountId: 'a1' }, { accountId: 'a2' }]);
  });

  it('the header names no one account: its button says All Inboxes and still opens the accounts', async () => {
    await mountUnified();
    const header = document.querySelector('.mv-header');
    expect(header.textContent).not.toContain('a1@example.test');
    expect(screen.queryByRole('button', { name: t('mobile.switcher.open', { email: 'a1@example.test' }) })).toBeNull();
    const button = screen.getByRole('button', { name: t('mobile.switcher.open', { email: t('sidebar.allInboxes') }) });
    // It shows every shown account's avatar, not one account's.
    expect([...button.querySelectorAll('.mv-header__avatars .mv-avatar')].map((a) => a.textContent)).toEqual(['A', 'A']);
    fireEvent.click(button);
    expect(screen.getByRole('dialog', { name: t('mobile.switcher.title') })).toBeTruthy();
  });

  it('the header holds the menu, the titles, Select and search, then the sub-line row, nothing else', async () => {
    await mountUnified();
    await syncState('a1', 'syncing');
    const header = document.querySelector('.mv-header');
    expect(header.querySelector('.mv-chip')).toBeNull();
    expect([...header.children].map((el) => {
      if (el.matches('.mv-header__titles')) return 'titles';
      if (el.matches('.mv-header__sub')) return 'sub';
      return el.getAttribute('aria-label');
    })).toEqual([
      t('mobile.drawer.open'), 'titles', t('mobile.quickActions.select'), t('mobile.search.open'), 'sub',
    ]);
  });

  it('the message count sits beside the title; All Inboxes\' account button does not repeat the title', async () => {
    await mountUnified();
    const title = screen.getByRole('heading', { level: 1 });
    const count = document.querySelector('.mv-header__count');
    expect(count.textContent).toBe(t('common.messageCount', { count: 4 }));
    expect(count.parentElement).toBe(title.parentElement);
    expect(title.parentElement.classList.contains('mv-header__line')).toBe(true);
    const button = screen.getByRole('button', { name: t('mobile.switcher.open', { email: t('sidebar.allInboxes') }) });
    expect(button.textContent).not.toContain(t('sidebar.allInboxes'));
    expect(button.querySelector('.mv-header__chevron')).toBeTruthy();
  });

  it('All Inboxes shows at most three avatars, then how many more', async () => {
    engine.accounts = ['a1', 'a2', 'a3', 'a4', 'a5'].map(acct);
    await mountUnified();
    const button = screen.getByRole('button', { name: t('mobile.switcher.open', { email: t('sidebar.allInboxes') }) });
    expect(button.querySelectorAll('.mv-header__avatars .mv-avatar').length).toBe(3);
    expect(button.querySelector('.mv-header__more').textContent).toBe('+2');
  });

  it('the status line sits under the title: checking, failed with a retry, updated, and the outbox count', async () => {
    await mountUnified();
    expect(document.querySelector('.mv-statusbar')).toBeNull();
    await syncState('a1', 'idle');
    await syncState('a2', 'idle');
    const line = () => document.querySelector('.mv-header [data-mv-status-line]');
    expect(line().textContent).toContain(t('mobile.status.updatedNow'));
    // One of the two accounts being checked: the line counts what is still checking.
    await syncState('a2', 'syncing');
    expect(line().textContent).toContain(t('mobile.status.checking'));
    await syncState('a1', 'syncing');
    expect(line().textContent).toContain(t('mobile.status.checkingMany', { accounts: 2 }));
    await syncState('a1', 'idle');
    await syncState('a2', 'error', 'NETWORK');
    expect(within(line()).getByRole('button', { name: t('mobile.status.failed') })).toBeTruthy();
    await syncState('a2', 'idle');
    expect(line().textContent).toContain(t('mobile.status.updatedNow'));
    await act(async () => { storeModule.useMobileStore.setState({ pending: 2 }); });
    expect(line().textContent).toContain(t('mobile.actions.waiting', { count: 2 }));
    await act(async () => { storeModule.useMobileStore.setState({ pending: 0 }); });
    expect(line().textContent).not.toContain(t('mobile.actions.waiting', { count: 2 }));
  });

  it('one account in front: the account button names it under the folder title', async () => {
    engine.accounts = [acct('a1')];
    window.history.replaceState({}, '', '/mobile.html');
    vi.resetModules();
    const { default: App } = await import('../App.jsx');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    render(<App />);
    await waitFor(() => expect(document.querySelector('[data-index="0"][data-loaded="1"]')).toBeTruthy());
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('sidebar.inbox'));
    const button = screen.getByRole('button', { name: t('mobile.switcher.open', { email: 'a1@example.test' }) });
    expect(button.textContent).toContain('a1@example.test');
    expect(document.querySelector('.mv-header__count').textContent).toBe(t('common.messageCount', { count: 2 }));
  });

  it('the folder drawer keeps All Inboxes and every account whatever is open; only the mark moves', async () => {
    await mountUnified();
    fireEvent.click(screen.getByRole('button', { name: t('mobile.drawer.open') }));
    let drawer = screen.getByRole('dialog', { name: t('mobile.drawer.title') });
    // The head names All Inboxes, never one account; no account's folders while All Inboxes is open.
    expect(drawer.querySelector('.mv-drawer__head').textContent).not.toContain('a1@example.test');
    expect(within(drawer).queryByText('Sent')).toBeNull();
    expect(within(drawer).queryByText(t('mobile.drawer.empty'))).toBeNull();
    expect(within(drawer).getByRole('button', { name: t('sidebar.allInboxes') }).getAttribute('aria-current')).toBe('true');
    expect(within(drawer).getByRole('button', { name: t('mobile.settings.title') })).toBeTruthy();
    expect([...drawer.querySelectorAll('[data-mv-drawer-account]')].map((h) => h.dataset.mvDrawerAccount)).toEqual(['a1', 'a2']);
    // A tap on a1 opens it; the drawer opened again still lists All Inboxes and both accounts, marks
    // a1 and lists its folders under the accounts. A tap there opens a1's Sent.
    await act(async () => { fireEvent.click(drawer.querySelector('[data-mv-drawer-account="a1"]')); });
    await waitFor(() => expect(store().activeFolder).not.toBe(storeModule.ALL_INBOXES));
    expect(store().activeAccountId).toBe('a1');
    fireEvent.click(screen.getByRole('button', { name: t('mobile.drawer.open') }));
    drawer = screen.getByRole('dialog', { name: t('mobile.drawer.title') });
    expect(drawer.querySelector('[data-mv-drawer-all-inboxes]').getAttribute('aria-current')).toBeNull();
    expect([...drawer.querySelectorAll('[data-mv-drawer-account]')].map((h) => h.dataset.mvDrawerAccount)).toEqual(['a1', 'a2']);
    expect(drawer.querySelector('[data-mv-drawer-account="a1"]').getAttribute('aria-current')).toBe('true');
    // As desktop's foldOnSelect: the picked account's folders start folded; its chevron opens them.
    await waitFor(() => expect(drawer.querySelector('[data-mv-drawer-fold]')?.getAttribute('aria-expanded')).toBe('false'));
    expect(within(drawer).queryByRole('button', { name: new RegExp(`^${t('mobile.folder.sent')}`) })).toBeNull();
    fireEvent.click(drawer.querySelector('[data-mv-drawer-fold]'));
    const sent = await within(drawer).findByRole('button', { name: new RegExp(`^${t('mobile.folder.sent')}`) });
    await act(async () => { fireEvent.click(sent); });
    expect(screen.queryByRole('dialog', { name: t('mobile.drawer.title') })).toBeNull();
    await waitFor(() => expect(store().activeFolder).toBe('Sent'));
    expect(store().activeAccountId).toBe('a1');
  });

  it('a tap on an account in the drawer opens that account\'s inbox', async () => {
    await mountUnified();
    fireEvent.click(screen.getByRole('button', { name: t('mobile.drawer.open') }));
    const drawer = screen.getByRole('dialog', { name: t('mobile.drawer.title') });
    await act(async () => { fireEvent.click(drawer.querySelector('[data-mv-drawer-account="a2"]')); });
    expect(screen.queryByRole('dialog', { name: t('mobile.drawer.title') })).toBeNull();
    await waitFor(() => expect(store().activeAccountId).toBe('a2'));
    expect(store().activeFolder).toBe('INBOX');
  });

  it('All Inboxes in the drawer closes it and stays on All Inboxes', async () => {
    await mountUnified();
    fireEvent.click(screen.getByRole('button', { name: t('mobile.drawer.open') }));
    const drawer = screen.getByRole('dialog', { name: t('mobile.drawer.title') });
    fireEvent.click(within(drawer).getByRole('button', { name: t('sidebar.allInboxes') }));
    expect(screen.queryByRole('dialog', { name: t('mobile.drawer.title') })).toBeNull();
    expect(store().activeFolder).toBe(storeModule.ALL_INBOXES);
  });

  it('the drawer\'s head closes the drawer and opens the accounts', async () => {
    await mountUnified();
    fireEvent.click(screen.getByRole('button', { name: t('mobile.drawer.open') }));
    const drawer = screen.getByRole('dialog', { name: t('mobile.drawer.title') });
    fireEvent.click(within(drawer).getByRole('button', { name: t('mobile.switcher.open', { email: t('sidebar.allInboxes') }) }));
    expect(screen.queryByRole('dialog', { name: t('mobile.drawer.title') })).toBeNull();
    expect(screen.getByRole('dialog', { name: t('mobile.switcher.title') })).toBeTruthy();
  });

  it('the drawer counts every account\'s drafts and reminders, and a draft opens from its own account', async () => {
    engine.drafts = [draft('d1', 'a1'), draft('d2', 'a2')];
    engine.followUps = [followUp('f2', 'a2')];
    await mountUnified();
    fireEvent.click(screen.getByRole('button', { name: t('mobile.drawer.open') }));
    await waitFor(() => expect(screen.getByLabelText(t('mobile.drafts.count', { count: 2 }))).toBeTruthy());
    expect(screen.getByLabelText(t('mobile.followUp.count', { count: 1 }))).toBeTruthy();
    fireEvent.click(document.querySelector('[data-mv-drafts]'));
    await waitFor(() => expect(screen.getByText('Draft d2')).toBeTruthy());
    fireEvent.click(screen.getByText('Draft d2'));
    await waitFor(() => expect(document.querySelector('[data-mv-from-chip] .mv-compose__from-address')?.textContent).toBe('a2@example.test'));
  });

  it('a lapsed sign-in shows for any account in the list, not only the one in front', async () => {
    engine.accounts = [acct('a1'), { ...acct('a2'), needsAuth: true, oauth: true }];
    await mountUnified();
    expect(screen.getByText(t('mobile.issues.signInOne', { email: 'a2@example.test' }))).toBeTruthy();
    expect(document.querySelectorAll('[data-mv-issue-row]').length).toBe(1);
  });

  it('pull to refresh syncs every account', async () => {
    await mountUnified();
    engine.calls = [];
    await act(async () => { await store().refresh(); });
    expect(callsOf('mobile.sync.refresh')).toEqual([{ accountId: 'a1' }, { accountId: 'a2' }]);
  });
});

describe('the Drafts folder in the app', () => {
  let offsetHeight;
  let offsetWidth;
  beforeEach(() => {
    offsetHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800);
    offsetWidth = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(375);
    engine.folders = { a1: [inbox(3), { ...folder('Drafts'), specialUse: '\\Drafts' }, folder('Sent')], a2: [inbox(4)] };
    engine.drafts = [draft('d1', 'a1'), draft('d2', 'a2'), draft('d3', 'a1')];
  });
  afterEach(() => {
    offsetHeight.mockRestore();
    offsetWidth.mockRestore();
    vi.restoreAllMocks();
  });

  async function mountApp() {
    window.history.replaceState({}, '', '/mobile.html');
    vi.resetModules();
    const { default: App } = await import('../App.jsx');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    render(<App />);
    await waitFor(() => expect(document.querySelector('[data-index="0"][data-loaded="1"]')).toBeTruthy());
  }
  async function openFolder(label) {
    fireEvent.click(screen.getByRole('button', { name: t('mobile.drawer.open') }));
    const drawer = screen.getByRole('dialog', { name: t('mobile.drawer.title') });
    fireEvent.click(within(drawer).getByText(label).closest('button'));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(label));
  }

  it('lists the open account\'s local drafts above the list, outside it, and a tap opens one in compose', async () => {
    await mountApp();
    await openFolder(t('sidebar.drafts'));
    const block = await waitFor(() => {
      const el = document.querySelector('[data-mv-local-drafts]');
      expect(el.textContent).toContain('Draft d1');
      return el;
    });
    expect(block.textContent).toContain('Draft d3');
    expect(block.textContent).not.toContain('Draft d2');
    // Outside the virtual scroller, before it, as the outbox row is.
    await waitFor(() => expect(document.querySelector('[data-mv-list]')).toBeTruthy());
    const list = document.querySelector('[data-mv-list]');
    expect(list.contains(block)).toBe(false);
    expect(block.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The server's Drafts folder is empty: no empty-folder note under the local drafts.
    expect(document.querySelector('.mv-list__empty')).toBeNull();
    // Each row has its delete, as on the drafts screen.
    expect(within(block).getByRole('button', { name: t('mobile.drafts.delete', { subject: 'Draft d1' }) })).toBeTruthy();
    fireEvent.click(within(block).getByText('Draft d1'));
    await waitFor(() => expect(document.querySelector('[data-mv-from-chip] .mv-compose__from-address')?.textContent).toBe('a1@example.test'));
    expect(callsOf('mobile.drafts.get')).toEqual([{ id: 'd1' }]);
  });

  it('another folder shows no local drafts, and the empty note is back where there are none', async () => {
    await mountApp();
    expect(document.querySelector('[data-mv-local-drafts]')).toBeNull();
    await openFolder('Sent');
    expect(document.querySelector('[data-mv-local-drafts]')).toBeNull();
    engine.drafts = [draft('d2', 'a2')];
    await openFolder(t('sidebar.drafts'));
    await waitFor(() => expect(document.querySelector('.mv-list__empty')).toBeTruthy());
    expect(document.querySelector('[data-mv-local-drafts]')).toBeNull();
  });
});
