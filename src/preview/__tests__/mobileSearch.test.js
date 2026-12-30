import { it, expect, vi } from 'vitest';
import { searchPhone } from '../mobileSearch';

function fixture(premium = true) {
  const accounts = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id }));
  const mail = {
    accounts,
    activeAccountId: 'a',
    activeMailbox: 'INBOX',
    unifiedInbox: true,
    accountMailboxes: {},
  };
  const prefs = { searchMailboxConcurrency: 3 };
  let active = 0,
    peak = 0;
  const rpc = vi.fn(async (method, args) => {
    if (method === 'mobile.premium.status') return { premium };
    if (method === 'mobile.tags.list') return { tags: [{ name: 'Private', id: 'secret' }] };
    if (method === 'mobile.tags.forMessages') return { tags: [['secret']] };
    if (method === 'mobile.fields.list')
      return {
        fields: [
          { name: 'Global', id: 'shared' },
          { name: 'Personal', id: args.accountId },
        ],
      };
    if (method === 'mobile.fields.values')
      return { values: [{ shared: 'ready', [args.items[0].accountId]: 'ready' }] };
    if (!['mobile.search.server', 'mobile.search.local'].includes(method)) throw new Error(method);
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    return {
      rows: [
        { accountId: args.accountId, folder: args.folder, uid: 1, subject: 'Travel', dateMs: Date.now() },
      ],
    };
  });
  const run = (location, query = 'travel') =>
    searchPhone({ mail, prefs, query, filters: { location }, active: () => true, rpc });
  return { run, rpc, peak: () => peak, prefs, mail };
}
it.each([1, 2, 3, 4, 5])('applies the paid mailbox concurrency %s to local and server scopes', async (n) => {
  const f = fixture();
  f.prefs.searchMailboxConcurrency = n;
  const result = await f.run('all');
  expect(f.peak()).toBe(n);
  expect(result.rows).toHaveLength(6);
  expect(result.error).toBeNull();
  expect(f.rpc.mock.calls.filter(([m]) => m === 'mobile.search.server')).toHaveLength(6);
  expect(f.rpc.mock.calls.filter(([m]) => m === 'mobile.search.local')).toHaveLength(6);
});
it('limits a free search to one mailbox and keeps local tag names off the network', async () => {
  const f = fixture(false);
  const result = await f.run('server', 'travel tag:Private');
  expect(f.peak()).toBe(1);
  expect(result.rows).toHaveLength(6);
  expect(
    f.rpc.mock.calls
      .filter(([method]) => method === 'mobile.search.server')
      .every(([, args]) => args.query === 'travel'),
  ).toBe(true);
  expect(f.rpc.mock.calls.some(([m]) => m === 'mobile.search.local')).toBe(false);
});
it('searches tags and typed operators locally without any server work', async () => {
  const f = fixture();
  const result = await f.run('local', 'tag:Private from:"Ana Brandt" has:attachment');
  expect(result.rows).toHaveLength(6);
  expect(result.definition).toEqual({ unsupported: ['local'] });
  expect(f.rpc.mock.calls.some(([m]) => m === 'mobile.search.server')).toBe(false);
  expect(f.rpc).toHaveBeenCalledWith(
    'mobile.search.local',
    expect.objectContaining({ query: 'tag:Private', sender: 'Ana Brandt', hasAttachments: true }),
  );
});

it('retains the executed search scope and operators for the native view index', async () => {
  const { definition, rows } = await fixture().run('all', 'subject:Travel tag:Private field:Global -old');
  expect(rows).toHaveLength(6);
  expect(definition).toMatchObject({
    accounts: ['a', 'b', 'c', 'd', 'e', 'f'],
    mailboxes: ['INBOX'],
    subject: 'Travel',
    tags: ['secret'],
    fields: [{ fieldId: 'shared', op: 'isSet', value: null }],
    excludeTerms: ['old'],
    unread: null,
    starred: null,
  });
});

it('cannot save account-local fields with different IDs under the same name', async () => {
  const { definition, rows } = await fixture().run('all', 'field:Personal');
  expect(rows).toHaveLength(6);
  expect(definition).toEqual({ unsupported: ['fields'] });
});

it('keeps the same nested folder scope for the mobile search and its saved view', async () => {
  const { rpc, mail, prefs } = fixture();
  mail.unifiedInbox = false;
  mail.accountMailboxes.a = [
    { path: 'Projects', delimiter: '/', children: [{ path: 'Projects/A' }] },
    { path: 'Projects-Old' },
  ];
  const { rows, definition } = await searchPhone({
    mail,
    prefs,
    query: 'travel',
    filters: { folder: 'sub:Projects' },
    active: () => true,
    rpc,
  });
  const paths = ['Projects', 'Projects/A'];
  expect(rows.map((row) => row.folder).sort()).toEqual(paths);
  expect(definition).toMatchObject({ accounts: ['a'], mailboxes: paths });
});

it('stops paging the local index past the newest rows a search shows and says it was cut', async () => {
  const mail = { accounts: [{ id: 'a' }], activeAccountId: 'a', activeMailbox: 'INBOX', unifiedInbox: false, accountMailboxes: {} };
  const rpc = vi.fn(async (method, args) => {
    if (method === 'mobile.premium.status') return { premium: false };
    if (method === 'mobile.tags.list') return { tags: [] };
    if (method === 'mobile.fields.list') return { fields: [] };
    if (method !== 'mobile.search.local') throw new Error(method);
    const from = args.cursor ?? 0;
    if (from >= 2000) return { rows: [], cursor: null };
    const rows = Array.from({ length: 50 }, (_, i) => ({ accountId: 'a', folder: 'INBOX', uid: from + i + 1, dateMs: 1e12 - from - i }));
    return { rows, cursor: from + 50 };
  });
  const result = await searchPhone({ mail, prefs: {}, query: 'is:starred', filters: { location: 'local' }, active: () => true, rpc });
  expect(result.rows).toHaveLength(500);
  expect(result.rows[0].uid).toBe(1);
  expect(result.coverage).toEqual({ matched: 550, shown: 500 });
  expect(rpc.mock.calls.filter(([m]) => m === 'mobile.search.local').length).toBeLessThan(40);
});

it('searches the closest words when nothing matches, and saves those as the view', async () => {
  const f = fixture();
  const closeMatch = { query: 'taliesyn', sender: null, label: 'taliesyn' };
  const asked = [];
  const rpc = vi.fn(async (method, args) => {
    if (method === 'mobile.search.close') return asked.push(args), { closeMatch };
    if (method === 'mobile.search.server') return { rows: [] };
    if (method === 'mobile.search.local' && args.query !== 'taliesyn') return { rows: [] };
    return f.rpc(method, args);
  });
  const run = (query, location = 'all') =>
    searchPhone({ mail: f.mail, prefs: f.prefs, query, filters: { location }, active: () => true, rpc });
  const result = await run('tailesyn');
  expect(result.rows).toHaveLength(6);
  expect(result.closeMatch).toEqual(closeMatch);
  expect(result.definition.query).toBe('taliesyn');
  expect(asked).toEqual([{
    targets: ['a', 'b', 'c', 'd', 'e', 'f'].map((accountId) => ({ accountId, folders: ['INBOX'] })),
    query: 'tailesyn',
    sender: undefined,
  }]);
  expect((await run('taliesyn')).closeMatch).toBeNull();
  await run('tailesyn', 'server');
  expect(asked).toHaveLength(1);
});

it('asks the server for the words and every filter in one search', async () => {
  const { mail, prefs } = fixture();
  const rpc = vi.fn(async (method, args) => {
    if (method === 'mobile.premium.status') return { premium: true };
    const row = (uid, fromAddress) => ({ accountId: args.accountId, folder: args.folder, uid, fromAddress, subject: 'Offer', dateMs: Date.now() });
    return { rows: [row(1, 'tom@x.test'), row(3, 'bob@x.test'), row(2, 'ann@x.test')] };
  });
  const run = (query, filters) => searchPhone({
    rpc, prefs, mail: { ...mail, unifiedInbox: false }, query, filters: { location: 'server', ...filters }, active: () => true,
  });
  const asked = () => rpc.mock.calls.filter(([m]) => m === 'mobile.search.server').map(([, a]) => a);
  const result = await run('invoice subject:offer -old', { sender: 'tom || ann' });
  expect(asked()).toHaveLength(1);
  expect(asked()[0]).toMatchObject({ query: 'invoice', subject: 'offer', sender: 'tom || ann', exclude: ['old'] });
  expect(result.rows.map((row) => row.uid).sort()).toEqual([1, 2]);
  // A filter alone is a search too, but not one the server has no key for.
  rpc.mockClear();
  await run('', { starred: true });
  expect(asked()).toHaveLength(1);
  expect((await run('', { hasAttachments: true })).error).toBe('mobile.search.serverWords');
  expect(asked()).toHaveLength(1);
});

it('asks the server for the closest words too: the phone holds only recent mail', async () => {
  const f = fixture();
  const rpc = vi.fn(async (method, args) => {
    if (method === 'mobile.search.close') return { closeMatch: { query: 'registru && centras', sender: null, label: 'registru centras' } };
    if (method === 'mobile.search.server' && args.query === 'registru && centras') return f.rpc(method, args);
    if (method.startsWith('mobile.search.')) return { rows: [] };
    return f.rpc(method, args);
  });
  const result = await searchPhone({ mail: f.mail, prefs: f.prefs, query: 'registru centras', filters: { location: 'all' }, active: () => true, rpc });
  expect(result.rows).toHaveLength(6);
  expect(result.closeMatch.query).toBe('registru && centras');
});

it('reads the phone before any server and hands over each folder as it comes', async () => {
  const f = fixture(false);
  const seen = [];
  await searchPhone({ mail: f.mail, prefs: f.prefs, query: 'travel', filters: { location: 'all' }, active: () => true, rpc: f.rpc,
    onRows: (rows) => seen.push(rows.length) });
  const lanes = f.rpc.mock.calls.map(([m]) => m).filter((m) => /search\.(local|server)/.test(m));
  expect(lanes).toEqual([...Array(6).fill('mobile.search.local'), ...Array(6).fill('mobile.search.server')]);
  expect(seen.slice(0, 6)).toEqual([1, 2, 3, 4, 5, 6]);
});
it('names the folders it could not search', async () => {
  const f = fixture();
  const answer = f.rpc.getMockImplementation();
  f.rpc.mockImplementation(async (method, args) => {
    if (method === 'mobile.search.server' && args.accountId === 'b') throw new Error('no answer');
    return answer(method, args);
  });
  const result = await f.run('all');
  expect(result.error).toBe('mobile.search.partial');
  expect(result.failed).toEqual([{ accountId: 'b', folder: 'INBOX' }]);
});
