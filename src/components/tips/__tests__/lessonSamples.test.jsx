// @vitest-environment jsdom
//
// The live samples of lessons 15, 16, 18 and 19 (the owner's round 6). 15 and 16 search the
// person's own mail with the app's search (its own run, never the list's), show the first 10 hits
// as the list's rows, open the real search with "Show more" and open a hit for real. 18 draws the
// mailbox with the list's own mode controls and the real Explorer, all in the sample. 19 builds a
// view in the sample (the inbox with its mail hidden beside the view's own list) and makes it for
// real on request. A preview (readOnly) does none of it.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';

const searches = [];
vi.mock('../../../services/mailSearch.js', () => ({
  startMailSearch: vi.fn(async (request, onFrame) => {
    searches.push(request);
    queueMicrotask(() => onFrame({
      searchId: request.searchId, sequence: 1, terminal: true, lane: 'local',
      rows: globalThis.__lessonHits || [],
    }));
    return { unlisten: () => {} };
  }),
  cancelMailSearch: vi.fn(async () => {}),
}));
vi.mock('../../../services/searchTargets.js', async (importOriginal) => ({
  ...(await importOriginal()),
  buildSearchTargets: vi.fn(async () => [{ accountId: 'acct-1', mailbox: 'INBOX' }]),
}));
vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
}));
vi.mock('../../../services/billingApi', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchPricing: vi.fn().mockRejectedValue(new Error('offline')),
}));
const openEmailInWindow = vi.fn(async () => {});
vi.mock('../../../services/workflows/readerWindow', async (importOriginal) => ({
  ...(await importOriginal()),
  openEmailInWindow,
}));
vi.mock('../../RowQuickActions', () => ({ RowQuickActions: () => null }));
vi.mock('../../TagChips', () => ({ TagChips: () => null }));
vi.mock('../../email/BimiLogo', () => ({ BimiLogo: () => null }));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useSearchStore } = await import('../../../stores/searchStore');
const { useViewStore } = await import('../../../stores/viewStore');
const { useLifecycleStore } = await import('../../../stores/lifecycleStore');
const { useTagStore } = await import('../../../stores/tagStore');
const { buildSearchTargets } = await import('../../../services/searchTargets.js');
const { TIPS } = await import('../../../data/tips.js');
const { TipMessageView, TipBody } = await import('../TipMessageView');

const S = () => useSettingsStore.getState();
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };
const tip = (n) => TIPS[n - 1];
const tipRow = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: false, dismissed: false });
const openTip = (n, props = {}) => render(<TipMessageView row={tipRow(n)} tip={tip(n)} onOpenSettings={props.onOpenSettings || vi.fn()} />);
const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const sample = (id) => present(screen.queryByTestId(id), id);

const p = (name, address) => ({ name, address });
const mail = (uid, subject, from, date, extra = {}) => ({
  uid, subject, from, date, _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<m${uid}@x.example>`,
  flags: ['\\Seen'], source: 'server', snippet: `${subject} text`, to: [p('Ann Lee', 'ann@example.com')], ...extra,
});
// Newest first, as the list holds them: two years, several months, starred mail and attachments.
const MAIL = [
  mail(1, 'Cabin dates', p('Theo Grant', 'theo@mail.example'), '2026-03-10T10:00:00Z'),
  mail(2, 'Invoice 2291', p('Brightline Energy', 'billing@brightline.example'), '2026-03-08T10:00:00Z', { hasAttachments: true }),
  mail(3, 'Photos from Saturday', p('Joanna Kim', 'joanna@mail.example'), '2026-02-20T10:00:00Z', { hasAttachments: true, flags: ['\\Seen', '\\Flagged'] }),
  mail(4, 'Re: Cabin dates', p('Mara Lind', 'mara@mail.example'), '2026-02-02T10:00:00Z'),
  mail(5, 'Weekly digest 12', p('Fernway Forum', 'digest@fernway.example'), '2025-11-12T10:00:00Z'),
  mail(6, 'Weekly digest 11', p('Fernway Forum', 'digest@fernway.example'), '2025-10-05T10:00:00Z'),
  mail(7, 'Old friends dinner', p('Olu Ade', 'olu@mail.example'), '2025-06-01T10:00:00Z'),
];
const HITS = Array.from({ length: 12 }, (_, i) => mail(100 + i, `Hit ${i + 1}`, p('Theo Grant', 'theo@mail.example'),
  new Date(Date.UTC(2026, 2, 20 - i, 9)).toISOString()));

const typeInto = (input, value) => fireEvent.change(input, { target: { value } });
const lessonInput = () => present(document.querySelector('[data-testid="lesson-search"] [data-testid="lesson-search-input"]'), 'lesson box');
const lastSearch = () => searches.at(-1);

beforeEach(async () => {
  // The Explorer watches its own size (jsdom has no ResizeObserver).
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: PREMIUM });
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [], openId: null, peek: null });
  useSearchStore.getState().clearSearch();
  searches.length = 0;
  globalThis.__lessonHits = HITS;
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    emails: MAIL, sortedEmails: MAIL, localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: [{ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' }],
    selectEmail: vi.fn(async () => {}), setViewMode: vi.fn(),
  });
  useViewStore.setState({ views: [], activeViewId: null });
  useTagStore.setState({ tags: [] });
  openEmailInWindow.mockClear();
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  delete globalThis.__lessonHits;
});

describe('lesson 15: search your own mail in the lesson', () => {
  it('searches as typed, through the app\'s search with its operators', async () => {
    openTip(15);
    typeInto(lessonInput(), 'subject:invoice is:starred cabin');
    await waitFor(() => expect(searches.length).toBeGreaterThan(0));
    expect(lastSearch()).toMatchObject({ subject: 'invoice', starred: true, query: 'cabin' });
  });

  it('shows the first 10 hits as the list\'s own rows, and a Show more', async () => {
    openTip(15);
    typeInto(lessonInput(), 'cabin');
    const results = await waitFor(() => {
      const box = sample('lesson-search-results');
      expect(box.querySelectorAll('[data-testid="mini-row"]')).toHaveLength(10);
      return box;
    });
    expect(results.textContent).toContain('Hit 1');
    expect(results.textContent).not.toContain('Hit 11');
    // The list's own row, not a drawing of one.
    expect(results.querySelectorAll('.virtual-row')).toHaveLength(10);
    expect(sample('lesson-search-more')).toBeTruthy();
  });

  it('leaves the app\'s own search and its history alone while it searches', async () => {
    openTip(15);
    typeInto(lessonInput(), 'cabin');
    await waitFor(() => expect(screen.queryByTestId('lesson-search-results')?.querySelectorAll('[data-testid="mini-row"]').length).toBe(10));
    expect(useSearchStore.getState().searchActive).toBe(false);
    expect(useSearchStore.getState().searchQuery).toBe('');
    expect(S().searchHistory || []).toHaveLength(0);
  });

  // The search shows in the List while it lasts; the person's saved List / Explorer choice is
  // theirs, and Clear puts the Explorer back.
  it('Show more opens the app\'s search with the query, in the list', async () => {
    useSettingsStore.setState({ emailListView: 'explorer' });
    const input = document.createElement('input');
    input.setAttribute('data-testid', 'mail-search-input');
    document.body.appendChild(input);
    openTip(15);
    typeInto(lessonInput(), 'cabin');
    await waitFor(() => expect(screen.queryByTestId('lesson-search-results')?.querySelectorAll('[data-testid="mini-row"]').length).toBe(10));
    const before = searches.length;
    fireEvent.click(sample('lesson-search-more'));
    expect(useSearchStore.getState().searchQuery).toBe('cabin');
    expect(useSearchStore.getState().searchActive).toBe(true);
    expect(useSearchStore.getState().searchInList).toBe(true);
    expect(S().emailListView).toBe('explorer');
    await waitFor(() => expect(searches.length).toBe(before + 1));
    expect(lastSearch()).toMatchObject({ query: 'cabin' });
    await waitFor(() => expect(document.activeElement).toBe(input));
    act(() => { useSearchStore.getState().clearSearch(); });
    expect(useSearchStore.getState().searchInList).toBe(false);
    expect(S().emailListView).toBe('explorer');
  });

  // A double click on the list's row opens a reader window; in the lesson a hit opens in the
  // reader, once, and nothing else of the row's own reaches the app.
  it('a double click on a hit opens no window', async () => {
    openTip(15);
    typeInto(lessonInput(), 'cabin');
    const results = await waitFor(() => {
      const box = sample('lesson-search-results');
      expect(box.querySelectorAll('[data-testid="mini-row"]')).toHaveLength(10);
      return box;
    });
    const row = within(results).getByText('Hit 3');
    fireEvent.doubleClick(row);
    await act(() => new Promise((done) => setTimeout(done, 0)));
    expect(openEmailInWindow).not.toHaveBeenCalled();
  });

  // The daemon runs one search at a time: a list search that starts while the lesson is still
  // building its targets keeps running, and the lesson's waits for it.
  it('backs off when the list\'s own search starts while the lesson builds its targets', async () => {
    let release;
    buildSearchTargets.mockImplementationOnce(() => new Promise((done) => { release = () => done([{ accountId: 'acct-1', mailbox: 'INBOX' }]); }));
    openTip(15);
    typeInto(lessonInput(), 'cabin');
    await waitFor(() => expect(release).toBeTypeOf('function'));
    act(() => { useSearchStore.setState({ isSearching: true }); });
    await act(async () => { release(); await new Promise((done) => setTimeout(done, 50)); });
    expect(searches).toHaveLength(0);
    act(() => { useSearchStore.setState({ isSearching: false }); });
    await waitFor(() => expect(searches).toHaveLength(1), { timeout: 3000 });
    expect(lastSearch()).toMatchObject({ query: 'cabin' });
  });

  it('a click on a hit opens that email for real', async () => {
    openTip(15);
    typeInto(lessonInput(), 'cabin');
    const results = await waitFor(() => {
      const box = sample('lesson-search-results');
      expect(box.querySelectorAll('[data-testid="mini-row"]')).toHaveLength(10);
      return box;
    });
    fireEvent.click(within(results).getByText('Hit 3'));
    const select = useMailStore.getState().selectEmail;
    await waitFor(() => expect(select).toHaveBeenCalledTimes(1));
    expect(select).toHaveBeenCalledWith(102, 'server', 'INBOX',
      expect.objectContaining({ accountId: 'acct-1', mailbox: 'INBOX', uid: 102, header: expect.objectContaining({ uid: 102, _accountId: 'acct-1', _mailbox: 'INBOX' }) }));
  });

  it('an operator chip adds itself to the lesson\'s box and searches', async () => {
    openTip(15);
    const chip = screen.getAllByTestId('tip-chip').find((el) => el.querySelector('code')?.textContent === 'is:starred');
    fireEvent.click(present(chip?.closest('button') || chip, 'is:starred chip'));
    const box = sample('lesson-search');
    await waitFor(() => expect(within(box).getAllByTestId('search-tag').map((el) => el.textContent)).toContain('is:starred'));
    await waitFor(() => expect(lastSearch()).toMatchObject({ starred: true }));
  });

  it('a preview searches nothing and opens nothing', async () => {
    render(<TipBody tip={tip(15)} readOnly onDone={() => {}} />);
    typeInto(lessonInput(), 'cabin');
    await act(() => new Promise((done) => setTimeout(done, 600)));
    expect(searches).toHaveLength(0);
  });
});

describe('lesson 16: the Search Filters on the lesson\'s search', () => {
  it('applies the filters the panel offers, and Show more carries them', async () => {
    openTip(16);
    const box = sample('lesson-search');
    fireEvent.click(within(box).getByRole('checkbox', { name: t('search.hasAttachments') }));
    await waitFor(() => expect(lastSearch()).toMatchObject({ hasAttachments: true }));
    fireEvent.click(within(box).getByRole('checkbox', { name: t('search.starred') }));
    fireEvent.click(within(box).getByRole('button', { name: t('search.week') }));
    typeInto(within(box).getByPlaceholderText(t('search.emailName')), 'theo');
    await waitFor(() => expect(lastSearch()).toMatchObject({ hasAttachments: true, starred: true, sender: 'theo' }));
    expect(lastSearch().dateFrom).toEqual(expect.any(Number));
    await waitFor(() => expect(screen.queryByTestId('lesson-search-results')?.querySelectorAll('[data-testid="mini-row"]').length).toBe(10));
    // Nothing reached the app's own filters until Show more.
    expect(useSearchStore.getState().searchFilters).toMatchObject({ hasAttachments: false, starred: false, sender: '' });
    fireEvent.click(sample('lesson-search-more'));
    expect(useSearchStore.getState().searchFilters).toMatchObject({ hasAttachments: true, starred: true, sender: 'theo' });
    expect(useSearchStore.getState().searchActive).toBe(true);
  });
});

describe('lesson 18: the mailbox with the list\'s own mode controls', () => {
  const explorer = () => sample('lesson-explorer');

  it('switches the sample between List and Explorer, the setting untouched', () => {
    openTip(18);
    const box = explorer();
    expect(box.querySelector('[data-testid="explorer-view"]')).toBeNull();
    fireEvent.click(present(box.querySelector('[data-testid="mail-view-explorer"]'), 'Explorer switch'));
    const view = present(box.querySelector('[data-testid="explorer-view"]'), 'explorer');
    const years = [...view.querySelectorAll('[data-testid="explorer-group-row"]')].map((el) => el.dataset.label);
    expect(years).toEqual(['2026', '2025']);
    expect(S().emailListView).toBe('list');
  });

  it('drills Year, Month and back in the sample, and its rows open nothing', () => {
    openTip(18);
    const box = explorer();
    fireEvent.click(box.querySelector('[data-testid="mail-view-explorer"]'));
    fireEvent.click(within(box).getByRole('button', { name: t('explorer.openGroup', { name: '2025' }) }));
    expect([...box.querySelectorAll('.explorer-crumb')].map((el) => el.textContent)).toContain('2025');
    const months = [...box.querySelectorAll('[data-testid="explorer-group-row"]')].map((el) => el.dataset.label);
    expect(months).toEqual(['November', 'October', 'June']);
    fireEvent.click(within(box).getByRole('button', { name: t('explorer.openGroup', { name: 'June' }) }));
    fireEvent.click(within(box).getByText('Old friends dinner'));
    expect(useMailStore.getState().selectEmail).not.toHaveBeenCalled();
    expect(S().explorerPaths).toEqual({});
    fireEvent.click(present(box.querySelector('[data-testid="explorer-back"]'), 'back'));
    expect([...box.querySelectorAll('[data-testid="explorer-group-row"]')].map((el) => el.dataset.label)).toEqual(['November', 'October', 'June']);
  });

  it('Browse by and Date detail change the sample only', () => {
    openTip(18);
    const box = explorer();
    fireEvent.click(box.querySelector('[data-testid="mail-view-explorer"]'));
    fireEvent.click(box.querySelector('[data-testid="explorer-options"]'));
    fireEvent.change(present(box.querySelector('[data-testid="explorer-grouping"]'), 'browse by'), { target: { value: 'sender' } });
    const senders = [...box.querySelectorAll('[data-testid="explorer-group-row"]')].map((el) => el.dataset.label);
    expect(senders).toContain('Fernway Forum');
    expect(S().explorerGrouping).toBe('date');
    fireEvent.change(box.querySelector('[data-testid="explorer-grouping"]'), { target: { value: 'date' } });
    fireEvent.change(within(box).getByRole('combobox', { name: t('explorer.dateDepth') }), { target: { value: 'day' } });
    expect(S().explorerDateDepth).toBe('month');
    fireEvent.click(within(box).getByRole('button', { name: t('explorer.openGroup', { name: '2026' }) }));
    fireEvent.click(within(box).getByRole('button', { name: t('explorer.openGroup', { name: 'March' }) }));
    expect(box.querySelectorAll('[data-testid="explorer-group-row"]').length).toBe(2);
  });

  it('Timeline puts the month headers on the sample\'s list only', () => {
    openTip(18);
    const box = explorer();
    expect(box.querySelectorAll('[data-testid="list-month-header"]')).toHaveLength(0);
    fireEvent.click(present(box.querySelector('[data-testid="timeline-toggle"]'), 'timeline'));
    expect(box.querySelectorAll('[data-testid="list-month-header"]').length).toBeGreaterThan(1);
    expect(S().listTimelineVisible).toBe(false);
  });

  it('says where the controls are and how to go down and back', () => {
    openTip(18);
    const text = present(screen.queryByTestId('tip-explainer'), 'explainer').textContent;
    expect(tip(18).points.map((point) => point.textKey)).toEqual(expect.arrayContaining(['tips.t18.whereText', 'tips.t18.drillText', 'tips.t18.backText']));
    for (const point of tip(18).points) expect(text).toContain(t(point.textKey));
  });
});

describe('lesson 19: build a view in the sample, then make it for real', () => {
  const views = () => sample('lesson-views');
  const inbox = () => present(views().querySelector('[data-testid="lesson-view-inbox"]'), 'inbox list');
  const list = () => present(views().querySelector('[data-testid="lesson-view-list"]'), 'view list');

  it('starts from a sender of the person\'s own mail: the inbox without it, the view with it', () => {
    openTip(19);
    expect(present(views().querySelector('[data-testid="lesson-view-sender"]'), 'sender pick').value).toBe('digest@fernway.example');
    expect(list().textContent).toContain('Weekly digest 12');
    expect(list().textContent).not.toContain('Cabin dates');
    expect(inbox().textContent).not.toContain('Weekly digest');
    fireEvent.click(present(views().querySelector('[data-testid="lesson-view-hide"]'), 'hide switch'));
    expect(inbox().textContent).toContain('Weekly digest 12');
    // The sample's switch is the sample's: the app's Hide view mail is as it was.
    expect(S().hideViewMail).toBe(false);
  });

  it('takes the other conditions: has attachments, a word, starred', () => {
    openTip(19);
    const kind = (k) => present(views().querySelector(`[data-testid="lesson-view-kind"][data-kind="${k}"]`), k);
    fireEvent.click(kind('attachments'));
    expect(list().textContent).toContain('Invoice 2291');
    expect(list().textContent).toContain('Photos from Saturday');
    expect(list().textContent).not.toContain('Cabin dates');
    expect(inbox().textContent).not.toContain('Invoice 2291');
    fireEvent.click(kind('starred'));
    expect(list().textContent).toContain('Photos from Saturday');
    expect(list().textContent).not.toContain('Invoice 2291');
    fireEvent.click(kind('word'));
    typeInto(present(views().querySelector('[data-testid="lesson-view-word"]'), 'word'), 'cabin');
    expect(list().textContent).toContain('Re: Cabin dates');
    expect(list().textContent).not.toContain('Weekly digest');
  });

  // A word a view has no home for (to:, subject:, in:, -word, an unknown tag:) makes a view that
  // names nothing, which the daemon reads as every message: Make stays off and says why.
  it('a word that names nothing a view can hold makes nothing', async () => {
    const createView = vi.fn(async (view) => ({ ok: true, view }));
    useViewStore.setState({ createView });
    openTip(19);
    fireEvent.click(views().querySelector('[data-testid="lesson-view-kind"][data-kind="word"]'));
    for (const word of ['to:bob@mail.example', 'subject:invoice', 'in:sent', '-cabin', 'tag:work']) {
      typeInto(present(views().querySelector('[data-testid="lesson-view-word"]'), 'word'), word);
      expect(sample('lesson-view-make').disabled, word).toBe(true);
      expect(sample('lesson-view-empty').textContent, word).toBe(t('tips.t19.namesNothing'));
      fireEvent.click(sample('lesson-view-make'));
    }
    await act(() => new Promise((done) => setTimeout(done, 0)));
    expect(createView).not.toHaveBeenCalled();
    typeInto(views().querySelector('[data-testid="lesson-view-word"]'), 'cabin');
    expect(sample('lesson-view-make').disabled).toBe(false);
    expect(screen.queryByTestId('lesson-view-empty')).toBeNull();
  });

  it('a tag: word names the person\'s tag', async () => {
    const createView = vi.fn(async (view) => ({ ok: true, view }));
    useViewStore.setState({ createView });
    useTagStore.setState({ tags: [{ id: 'tag-work', name: 'Work' }] });
    openTip(19);
    fireEvent.click(views().querySelector('[data-testid="lesson-view-kind"][data-kind="word"]'));
    typeInto(present(views().querySelector('[data-testid="lesson-view-word"]'), 'word'), 'tag:work');
    expect(sample('lesson-view-make').disabled).toBe(false);
    fireEvent.click(sample('lesson-view-make'));
    await waitFor(() => expect(createView).toHaveBeenCalledTimes(1));
    expect(createView.mock.calls[0][0].def.tags).toEqual(['tag-work']);
  });

  it('Make this view makes it for real, and Hide it turns on Hide view mail for it', async () => {
    const createView = vi.fn(async (view) => ({ ok: true, view }));
    useViewStore.setState({ createView });
    openTip(19);
    fireEvent.click(views().querySelector('[data-testid="lesson-view-kind"][data-kind="attachments"]'));
    fireEvent.click(sample('lesson-view-make'));
    await waitFor(() => expect(createView).toHaveBeenCalledTimes(1));
    const [made, premium] = createView.mock.calls[0];
    expect(premium).toBe(true);
    expect(made).toMatchObject({ builtin: null, def: expect.objectContaining({ hasAttachments: true }) });
    expect(made.name).toBeTruthy();
    fireEvent.click(await screen.findByTestId('lesson-view-hide-inbox'));
    expect(S().hideViewMail).toBe(true);
    expect(S().hideViewMailViews).toEqual([made.id]);
  });

  it('with Views hidden in the sidebar (a new install), Saved points at the Show option', async () => {
    const createView = vi.fn(async (view) => ({ ok: true, view }));
    useViewStore.setState({ createView });
    S().setSidebarHidden('views', true);
    openTip(19);
    fireEvent.click(sample('lesson-view-make'));
    expect((await screen.findByTestId('lesson-view-made')).textContent).toBe(t('tips.t19.madeHidden'));
    cleanup();
    S().setSidebarHidden('views', false);
    openTip(19);
    fireEvent.click(sample('lesson-view-make'));
    expect((await screen.findByTestId('lesson-view-made')).textContent).toBe(t('tips.t19.made'));
  });

  it('Hide it keeps the views already picked to hide, even with Hide view mail off', async () => {
    const createView = vi.fn(async (view) => ({ ok: true, view }));
    useViewStore.setState({ createView });
    useSettingsStore.setState({ hideViewMail: false, hideViewMailViews: ['picked-before'] });
    openTip(19);
    fireEvent.click(sample('lesson-view-make'));
    fireEvent.click(await screen.findByTestId('lesson-view-hide-inbox'));
    const [made] = createView.mock.calls[0];
    expect(S().hideViewMail).toBe(true);
    expect(S().hideViewMailViews).toEqual(['picked-before', made.id]);
  });

  it('past the free limit it says so and offers the upgrade', async () => {
    useSettingsStore.setState({ billingProfile: null });
    const createView = vi.fn(async () => ({ ok: false, reason: 'limit' }));
    useViewStore.setState({ createView });
    openTip(19);
    fireEvent.click(sample('lesson-view-make'));
    await waitFor(() => expect(createView).toHaveBeenCalledTimes(1));
    expect(createView.mock.calls[0][1]).toBe(false);
    expect((await screen.findByTestId('lesson-view-limit')).textContent).toContain(t('views.limitReached', { max: 3 }));
    expect(screen.queryByTestId('lesson-view-hide-inbox')).toBeNull();
  });

  it('keeps the Show Views in the sidebar option', () => {
    openTip(19);
    expect(document.querySelector('[data-testid="tip-option"][data-setting="sidebarViews"][data-value="show"]')).toBeTruthy();
  });

  it('a preview makes nothing', () => {
    const createView = vi.fn(async (view) => ({ ok: true, view }));
    useViewStore.setState({ createView });
    render(<TipBody tip={tip(19)} readOnly onDone={() => {}} />);
    fireEvent.click(sample('lesson-view-make'));
    expect(createView).not.toHaveBeenCalled();
  });
});
