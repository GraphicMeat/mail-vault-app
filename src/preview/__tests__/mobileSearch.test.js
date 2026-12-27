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

it('asks the server once for each sender keyword and keeps mail from any of them', async () => {
  const { mail, prefs } = fixture();
  const rpc = vi.fn(async (method, args) => {
    if (method === 'mobile.premium.status') return { premium: true };
    const row = (uid, fromAddress) => ({ accountId: args.accountId, folder: args.folder, uid, fromAddress, dateMs: Date.now() });
    return { rows: args.query === 'tom' ? [row(1, 'tom@x.test'), row(3, 'bob@x.test')] : [row(2, 'ann@x.test')] };
  });
  const result = await searchPhone({
    rpc, prefs, mail: { ...mail, unifiedInbox: false }, query: '',
    filters: { location: 'server', sender: 'tom || ann' }, active: () => true,
  });
  expect(rpc.mock.calls.filter(([m]) => m === 'mobile.search.server').map(([, a]) => a.query)).toEqual(['tom', 'ann']);
  expect(result.rows.map((row) => row.uid).sort()).toEqual([1, 2]);
});
