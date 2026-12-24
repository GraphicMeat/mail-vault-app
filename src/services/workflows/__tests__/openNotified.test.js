// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The rule this file protects: clicking a new-mail banner opens the message it announced, and when
// a saved view holds that message the list and the sidebar go to that view. Everything else (no
// view, no answer, a view that is gone) opens it in its folder, as before.

import '../bindStoreActions';

vi.mock('../../daemonClient', () => ({ daemonCall: vi.fn() }));
// Used by the cases that run the real reader only.
vi.mock('../../api', async original => ({ ...await original(), fetchEmailLight: vi.fn() }));
vi.mock('../../db', async original => ({ ...await original(), getLocalEmailLight: vi.fn(async () => null) }));
vi.mock('../../authUtils', async original => ({ ...await original(), resolveServerAccount: async (_, account) => ({ ok: true, account }) }));

const { daemonCall } = await import('../../daemonClient');
const api = await import('../../api');
const { useMailStore } = await import('../../../stores/mailStore');
const { useViewStore } = await import('../../../stores/viewStore');
const { useSearchStore } = await import('../../../stores/searchStore');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useViewHideStore } = await import('../../../stores/viewHideStore');
const { openNotified } = await import('../openNotified');

const row = (uid, extra = {}) => ({ uid, _accountId: 'a1', _mailbox: 'INBOX', messageId: `<${uid}@x>`, source: 'server', subject: `m${uid}`, date: '2026-12-23', ...extra });
const target = { accountId: 'a1', mailbox: 'INBOX', uid: 7 };
const actions = { activateAccount: useMailStore.getState().activateAccount, selectEmail: useMailStore.getState().selectEmail };

let holding, pages;
beforeEach(() => {
  holding = [{ available: true, viewIds: ['v1', 'v2'], messageId: '<7@x>' }];
  pages = [{ available: true, rows: [row(9), row(7)], total: 2, cursor: null }];
  daemonCall.mockReset();
  daemonCall.mockImplementation(async (method) => {
    if (method === 'views.holding') return holding.length > 1 ? holding.shift() : holding[0];
    if (method === 'views.evaluate') return pages.length > 1 ? pages.shift() : pages[0];
    if (method === 'views.folders') return { available: true, folders: [] };
    return {};
  });
  useSettingsStore.setState({ sidebarHidden: { views: false }, viewsSectionCollapsed: false });
  useViewStore.setState({ views: [{ id: 'v1', def: {} }, { id: 'v2', def: {} }] });
  useMailStore.setState({
    accounts: [{ id: 'a1', email: 'a@x' }, { id: 'a2', email: 'b@x' }], activeAccountId: 'a2', activeMailbox: 'INBOX',
    unifiedInbox: false, mailboxScope: null, selectedEmailId: null, deleteTombstones: new Map(),
    activateAccount: vi.fn(async (activeAccountId, activeMailbox) => useMailStore.setState({ activeAccountId, activeMailbox })),
    selectEmail: vi.fn(async key => useMailStore.setState({ selectedEmailId: key })),
  });
});
afterEach(() => {
  vi.useRealTimers();
  useViewStore.getState().closeView();
  useMailStore.setState(actions);
});

const mail = () => useMailStore.getState();
const openedInFolder = () => {
  expect(mail().activateAccount).toHaveBeenCalledWith('a1', 'INBOX');
  expect(mail().selectEmail).toHaveBeenLastCalledWith(7);
  expect(useViewStore.getState().activeViewId).toBe(null);
};

describe('openNotified', () => {
  it('switches to the first view that holds the message, with its row open and in sight', async () => {
    await openNotified(target);

    expect(daemonCall).toHaveBeenCalledWith('views.holding', expect.objectContaining({ accountId: 'a1', mailbox: 'INBOX', uid: 7, accounts: expect.any(Array) }));
    expect(useViewStore.getState()).toMatchObject({ activeViewId: 'v1', activeFolderKey: null, reveal: 'a1|INBOX|7' });
    expect(mail().selectEmail).toHaveBeenCalledTimes(1);
    expect(mail().selectEmail).toHaveBeenCalledWith('a1:INBOX:7', 'server', 'INBOX', null, expect.objectContaining({ uid: 7 }));
    expect(mail().activateAccount).not.toHaveBeenCalled();
  });

  // Which view, when more than one holds the message.
  describe('when several views hold the message', () => {
    const opened = viewId => {
      expect(useViewStore.getState()).toMatchObject({ activeViewId: viewId, reveal: 'a1|INBOX|7' });
      expect(mail().selectedEmailId).toBe('a1:INBOX:7');
    };

    it('stays in the open view when that is one of them', async () => {
      useViewStore.setState({ activeViewId: 'v2' });
      await openNotified({ ...target, viewId: 'v1' });
      opened('v2');
    });

    it('comes back to the view that was open when the answer is late', async () => {
      vi.useFakeTimers();
      holding = [{ available: false, reason: 'notIndexed', viewIds: [] }, holding[0]];
      useViewStore.setState({ activeViewId: 'v2' });
      await openNotified(target);
      openedInFolder();
      await vi.advanceTimersByTimeAsync(5000);
      opened('v2');
    });

    it('goes to the view the notification was raised for', async () => {
      await openNotified({ ...target, viewId: 'v2' });
      opened('v2');
    });

    it('goes to the first in the sidebar when neither view holds the message', async () => {
      useViewStore.setState({ activeViewId: 'v3' });
      await openNotified({ ...target, viewId: 'v4' });
      opened('v1');
    });
  });

  it('opens the folder when no view holds the message, leaving the view that was open', async () => {
    holding = [{ available: true, viewIds: [], messageId: '<7@x>' }];
    useViewStore.setState({ activeViewId: 'v2' });
    await openNotified(target);
    openedInFolder();
  });

  it('opens the folder when the sidebar shows no views', async () => {
    useSettingsStore.setState({ sidebarHidden: { views: true } });
    await openNotified(target);
    expect(daemonCall).not.toHaveBeenCalledWith('views.holding', expect.anything());
    openedInFolder();
  });

  it('opens the folder when the view was deleted before it could open', async () => {
    daemonCall.mockImplementation(async (method) => {
      if (method === 'views.holding') return holding[0];
      if (method === 'views.evaluate') throw new Error('no such view: v1');
      return {};
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await openNotified(target);
    openedInFolder();
  });

  it('never switches to a view for a message deleted here meanwhile', async () => {
    useMailStore.setState({ deleteTombstones: new Map([['a1|INBOX|7', 1]]) });
    await openNotified(target);
    openedInFolder();
  });

  it('leaves the view again when it does not list the message after all', async () => {
    pages = [{ available: true, rows: [row(9)], total: 1, cursor: null }];
    await openNotified(target);
    openedInFolder();
  });

  it('reads on down the view for a message past its first page', async () => {
    pages = [{ available: true, rows: [row(9)], total: 2, cursor: [1] }, { available: true, rows: [row(7)], total: 2, cursor: null }];
    await openNotified(target);
    expect(useViewStore.getState()).toMatchObject({ activeViewId: 'v1', reveal: 'a1|INBOX|7' });
    expect(mail().selectEmail).toHaveBeenCalledWith('a1:INBOX:7', 'server', 'INBOX', null, expect.objectContaining({ uid: 7 }));
  });

  it('opens the copy the view lists when that sits in another folder', async () => {
    pages = [{ available: true, rows: [row(70, { _mailbox: 'All Mail', messageId: '<7@x>' })], total: 1, cursor: null }];
    await openNotified(target);
    expect(mail().selectEmail).toHaveBeenCalledWith('a1:All Mail:70', 'server', 'All Mail', null, expect.objectContaining({ uid: 70 }));
  });

  it('keeps the open view, and the folder it is narrowed to, when the message is on its list', async () => {
    useViewStore.setState({ activeViewId: 'v1', activeFolderKey: 'inbox' });
    useSearchStore.getState().showRows([row(7)]);
    await openNotified(target);
    expect(daemonCall).not.toHaveBeenCalledWith('views.evaluate', expect.anything());
    expect(useViewStore.getState()).toMatchObject({ activeViewId: 'v1', activeFolderKey: 'inbox' });
    expect(mail().selectEmail).toHaveBeenCalledWith('a1:INBOX:7', 'server', 'INBOX', null, expect.objectContaining({ uid: 7 }));
  });

  it('unfolds the Views section the view sits in', async () => {
    useSettingsStore.setState({ viewsSectionCollapsed: true });
    await openNotified(target);
    expect(useSettingsStore.getState().viewsSectionCollapsed).toBe(false);
  });

  it('opens the message over a search of its own folder', async () => {
    holding = [{ available: true, viewIds: [], messageId: '<7@x>' }];
    useMailStore.setState({ activeAccountId: 'a1' });
    useSearchStore.setState({ searchActive: true, searchQuery: 'x' });
    await openNotified(target);
    expect(mail().selectEmail).toHaveBeenCalledWith(7);
    useSearchStore.getState().clearSearch();
  });

  it('opens only the folder when the banner named no message', async () => {
    await openNotified({ accountId: 'a1', mailbox: 'INBOX' });
    expect(mail().activateAccount).toHaveBeenCalledWith('a1', 'INBOX');
    expect(mail().selectEmail).not.toHaveBeenCalled();
    expect(daemonCall).not.toHaveBeenCalledWith('views.holding', expect.anything());
  });

  it('opens nothing for an account removed since the banner fired', async () => {
    await openNotified({ accountId: 'gone', mailbox: 'INBOX', uid: 1 });
    expect(mail().activateAccount).not.toHaveBeenCalled();
    expect(mail().selectEmail).not.toHaveBeenCalled();
  });

  // The click that launched the app: the index is still opening.
  describe('when the index cannot answer yet', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      holding = [{ available: false, reason: 'building', viewIds: [] }, { available: false, reason: 'notIndexed', viewIds: [] },
        { available: true, viewIds: ['v2'], messageId: '<7@x>' }];
    });

    it('opens the message at once and moves to its view when the answer comes', async () => {
      await openNotified(target);
      openedInFolder();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(useViewStore.getState()).toMatchObject({ activeViewId: 'v2', reveal: 'a1|INBOX|7' });
      expect(mail().selectedEmailId).toBe('a1:INBOX:7');
    });

    it('stays put when the person went somewhere else meanwhile', async () => {
      await openNotified(target);
      useMailStore.setState({ selectedEmailId: 9 });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(useViewStore.getState().activeViewId).toBe(null);
      expect(mail().selectedEmailId).toBe(9);
    });

    // The mail's body can take seconds to arrive; `selectEmail` answers when it has.
    it('stays put when the person moved on while the mail itself was still loading', async () => {
      let arrive;
      useMailStore.setState({ selectEmail: vi.fn(key => { useMailStore.setState({ selectedEmailId: key }); return new Promise(resolve => { arrive = resolve; }); }) });
      const open = openNotified(target);
      await vi.advanceTimersByTimeAsync(100);
      useMailStore.setState({ activeMailbox: 'Work', selectedEmailId: null });
      arrive();
      await open;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(useViewStore.getState().activeViewId).toBe(null);
      expect(mail()).toMatchObject({ activeMailbox: 'Work', selectedEmailId: null });
    });

    it('opens nothing in the folder the person went to while the mail\'s own was loading', async () => {
      let arrive;
      useMailStore.setState({ activateAccount: vi.fn(() => new Promise(resolve => { arrive = resolve; })) });
      const open = openNotified(target);
      await vi.advanceTimersByTimeAsync(100);
      useMailStore.setState({ activeAccountId: 'a2', activeMailbox: 'Work' });
      arrive();
      await open;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mail().selectEmail).not.toHaveBeenCalled();
      expect(useViewStore.getState().activeViewId).toBe(null);
    });

    it('asks no more once the index is turned off', async () => {
      holding = [{ available: false, reason: 'off', viewIds: [] }];
      await openNotified(target);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(daemonCall.mock.calls.filter(([method]) => method === 'views.holding')).toHaveLength(1);
    });
  });

  it('does not hold the message back for a slow answer', async () => {
    vi.useFakeTimers();
    let answer;
    daemonCall.mockImplementation((method) => {
      if (method === 'views.holding') return new Promise(resolve => { answer = resolve; });
      return Promise.resolve(method === 'views.evaluate' ? pages[0] : {});
    });
    const open = openNotified(target);
    await vi.advanceTimersByTimeAsync(1000);
    await open;
    openedInFolder();
    answer({ available: true, viewIds: ['v1'], messageId: '<7@x>' });
    await vi.advanceTimersByTimeAsync(100);
    expect(useViewStore.getState().activeViewId).toBe('v1');
  });

  // Two banners clicked one after the other: only the last one counts.
  describe('when a second notification is clicked meanwhile', () => {
    const second = { ...target, uid: 9 };

    it('opens the second one, both mails sitting in one view', async () => {
      const answers = [];
      daemonCall.mockImplementation((method) => {
        if (method === 'views.holding') return Promise.resolve(holding[0]);
        if (method === 'views.evaluate') return new Promise(resolve => { answers.push(() => resolve(pages[0])); });
        return Promise.resolve({ available: true, folders: [] });
      });
      const first = openNotified(target);
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      const next = openNotified(second);
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[0]();
      await first;
      answers[1]();
      await next;
      expect(useViewStore.getState()).toMatchObject({ activeViewId: 'v1', reveal: 'a1|INBOX|9' });
      expect(mail().selectedEmailId).toBe('a1:INBOX:9');
      expect(mail().activateAccount).not.toHaveBeenCalled();
    });

    it('never picks the first mail once its folder is there', async () => {
      holding = [{ available: true, viewIds: [], messageId: '<7@x>' }, { available: true, viewIds: ['v1'], messageId: '<9@x>' }];
      let arrive;
      useMailStore.setState({ activateAccount: vi.fn(() => new Promise(resolve => { arrive = resolve; })) });
      const first = openNotified(target);
      await vi.waitFor(() => expect(mail().activateAccount).toHaveBeenCalled());
      await openNotified(second);
      arrive();
      await first;
      expect(mail().selectedEmailId).toBe('a1:INBOX:9');
      expect(mail().selectEmail).toHaveBeenCalledTimes(1);
    });
  });

  // The view reads page after page toward the mail; the person does not wait for it.
  describe('while the view is read on toward the mail', () => {
    let next;
    beforeEach(() => {
      const [first, last] = [{ available: true, rows: [row(9)], total: 2, cursor: [1] }, { available: true, rows: [row(7)], total: 2, cursor: null }];
      daemonCall.mockImplementation((method, p) => {
        if (method === 'views.holding') return Promise.resolve(holding[0]);
        if (method === 'views.evaluate') return p.cursor ? new Promise(resolve => { next = () => resolve(last); }) : Promise.resolve(first);
        return Promise.resolve({ available: true, folders: [] });
      });
      next = null;
    });
    const midway = async meanwhile => {
      const open = openNotified(target);
      await vi.waitFor(() => expect(next).toBeTruthy());
      meanwhile();
      next();
      await open;
    };

    it('leaves the mail the person opened there open', async () => {
      await midway(() => useMailStore.setState({ selectedEmailId: 'a1:INBOX:9' }));
      expect(mail().selectedEmailId).toBe('a1:INBOX:9');
      expect(mail().selectEmail).not.toHaveBeenCalled();
      expect(useViewStore.getState()).toMatchObject({ activeViewId: 'v1', reveal: null });
    });

    it('leaves a search the person typed over the view', async () => {
      await midway(() => useSearchStore.setState({ searchQuery: 'invoice' }));
      expect(useSearchStore.getState().searchQuery).toBe('invoice');
      expect(mail().selectEmail).not.toHaveBeenCalled();
      expect(mail().activateAccount).not.toHaveBeenCalled();
      expect(useViewStore.getState().activeViewId).toBe('v1');
    });
  });

  // What the reader ends up showing: `selectEmail` is the real one here.
  describe('with the real reader', () => {
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      api.fetchEmailLight.mockReset();
      useSettingsStore.setState({ markAsReadMode: 'manual' });
      useMailStore.setState({ selectEmail: actions.selectEmail, emails: [], sortedEmails: [], localEmails: [], sentEmails: [],
        emailCache: new Map(), selectedEmail: null, error: null, loadingEmail: false });
    });

    it('says a mail deleted before the click could not be opened, in its folder', async () => {
      holding = [{ available: true, viewIds: [], messageId: null }];
      api.fetchEmailLight.mockRejectedValue(Object.assign(new Error('gone'), { messageGone: true }));
      await openNotified(target);
      expect(mail()).toMatchObject({ activeAccountId: 'a1', activeMailbox: 'INBOX', selectedEmail: null, loadingEmail: false });
      expect(mail().error).toContain('INBOX');
    });

    it('shows a mail its folder leaves out because a view holds it', async () => {
      const answer = daemonCall.getMockImplementation();
      daemonCall.mockImplementation(async (method, p) => (method === 'views.hidden_members'
        ? { available: true, members: { a1: { INBOX: { uids: [7], unread: 1 } } } } : answer(method, p)));
      useSettingsStore.setState({ hideViewMail: true, hideViewMailViews: ['v1'], sidebarHidden: { views: true } });
      await vi.waitFor(() => expect(useViewHideStore.getState().keys?.has('a1|INBOX|7')).toBe(true));
      api.fetchEmailLight.mockResolvedValue({ uid: 7, messageId: '<7@x>', subject: 'm7', html: '<p>hi</p>', flags: [] });
      useMailStore.setState({ activateAccount: vi.fn(async (activeAccountId, activeMailbox) => {
        useMailStore.setState({ activeAccountId, activeMailbox, emails: [row(7), row(9)] });
        useMailStore.getState().updateSortedEmails();
      }) });
      await openNotified(target);
      expect(mail().sortedEmails.map(e => e.uid)).toEqual([9]);
      expect(mail().selectedEmail).toMatchObject({ uid: 7, html: '<p>hi</p>' });
      useSettingsStore.setState({ hideViewMail: false, hideViewMailViews: [] });
      useViewHideStore.getState().clear();
    });
  });
});
