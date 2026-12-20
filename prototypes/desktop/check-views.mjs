// Exercise only the local adapter with the same five-account profile as the browser.
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const result = await build({
  entryPoints: ['prototypes/desktop/backend.js'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  plugins: [
    {
      name: 'profile',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/workspaceProfile\.js$/ }, () => ({
          path: resolve('prototypes/desktop/profile.js'),
        }));
      },
    },
  ],
});
const { createDemoBackend } = await import(
  'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64')
);
const b = createDemoBackend({ initialSettings: { 'mailvault-settings': { state: {} } } });
const invoke = (method, params = {}) => b.invoke('daemon_rpc', { method, params });
const refresh = () => b.restoreState(b.exportState());
const accounts = b.accounts.map((a) => ({ accountId: a.id, address: a.email, aliases: [] }));
const { searchDefinition } = await import('./views.js');
const { searchDemoMail } = await import('../../src/demo/aria/mailSearch.js');
const key = (m) => [m.accountId, m.mailbox, m.uid, m.messageId].join('|');
const keys = (rows) => rows.map(key).sort();
const evaluate = (def) => invoke('views.evaluate', { accounts, def, members: true });
const save = (id, def) => invoke('views.save', { view: { id, name: id, def } });

const scope = accounts.map(({ accountId }) => ({ accountId, localMailboxes: ['INBOX'] }));
const def = searchDefinition({ query: '', targets: scope, location: 'all' }, ['proofs'], []);
const original = (await evaluate(def)).rows;
assert.equal(original.length, 2);
await save('proofs', def);
await save('files', { ...def, hasAttachments: true });
refresh();
const saved = await invoke('views.evaluate', { viewId: 'proofs', accounts, members: true, limit: 1 });
assert.equal(saved.rows.length, 1);
assert.deepEqual(keys(saved.members), keys(original));
assert.equal((await invoke('views.counts', { accounts })).proofs, 2);
assert.equal((await invoke('views.counts', { accounts, unread: true })).files.total, 1);
assert.equal((await evaluate({ ...def, hasAttachments: true })).total, 1);
const [newest, oldest] = original;
const { accountId, mailbox } = newest;
assert.equal((await evaluate({ ...def, dateFrom: Math.floor(Date.parse(newest.date) / 1000) })).total, 1);
assert.equal((await evaluate({ ...def, dateTo: Math.floor(Date.parse(oldest.date) / 1000) })).total, 1);
assert.equal((await evaluate({ ...def, mailboxes: ['Sent'] })).total, 0);
assert.deepEqual(keys((await evaluate({ ...def, senders: [newest.from.address] })).rows), [key(newest)]);
assert.deepEqual(keys((await evaluate({ ...def, excludeSenders: [newest.from.address] })).rows), [
  key(oldest),
]);
assert.equal((await invoke('views.senders', { accounts, def })).senders.length, 2);
assert.equal(
  (await invoke('views.picker_members', { accounts })).members.proofs[accountId][mailbox].length,
  2,
);
const hidden = async (picks) =>
  (await invoke('views.hidden_members', { accounts, viewIds: ['proofs', 'files'], ...picks })).members;
assert.equal((await hidden({}))[accountId][mailbox].uids.length, 2);
assert.deepEqual(await hidden({ viewIdsByAccount: { [accountId]: [] } }), {});
assert.deepEqual(
  (
    await hidden({
      viewIdsByAccount: { [accountId]: [] },
      viewIdsByMailbox: { [accountId]: { [mailbox]: ['files'] } },
    })
  )[accountId][mailbox].uids,
  [newest.uid],
);
await invoke('fields.set', { fieldId: 'stage', value: 'approved', item: newest });
await invoke('fields.set', { fieldId: 'stage', value: 'pending', item: oldest });
const fields = [{ fieldId: 'stage', op: 'is', value: 'approved' }];
assert.deepEqual(keys((await evaluate({ ...def, fields })).members), [key(newest)]);
assert.deepEqual(keys((await evaluate({ ...def, fields: [{ ...fields[0], op: 'isNot' }] })).members), [
  key(oldest),
]);
const message = { accountId, mailbox, uid: newest.uid };
assert((await invoke('views.keywords', message)).keywords.length);
assert((await invoke('views.keyword_detail', { term: 'invoice', accounts })).total);
assert(
  (await invoke('search.suggest', { prefix: 'Ana', mailboxes: [mailbox], accounts: [accountId] })).some(
    (s) => s.address === newest.from.address,
  ),
);
assert(
  (await invoke('views.suggest_terms', { prefix: 'inv', accounts: [] })).some((t) => t.term === 'invoice'),
);
assert(
  (await invoke('views.suggest_senders', { prefix: 'Ana', accounts: [accountId] })).some(
    (s) => s.address === newest.from.address,
  ),
);

// Compare message identities against the original simulated search across
// all storage locations, folders, date/flag criteria and query operators.
const messages = b.snapshot().messages;
for (const location of ['server', 'local', 'all']) {
  for (const localMailboxes of [['INBOX'], ['Sent'], null]) {
    const targets = scope.map((t) => ({ ...t, localMailboxes }));
    for (const filters of [
      { subject: 'invoice' },
      { query: 'artwork' },
      { to: 'rowan', exclude: ['proofs'] },
      { unread: true },
      { starred: true },
      { sender: 'Ana', hasAttachments: true },
    ]) {
      const request = { location, targets, query: '', ...filters };
      const found = searchDemoMail(messages, request).rows;
      const saved = await evaluate(searchDefinition(request, [], []));
      assert.deepEqual(keys(saved.members), keys(found));
    }
  }
}
const folders = (await invoke('views.folders', { accounts, viewId: 'demo-invoices' })).folders;
const folder = folders.find((f) => f.key === 'inbox');
const inbox = await invoke('views.evaluate', {
  viewId: 'demo-invoices',
  accounts,
  folder: folder.targets,
  members: true,
});
assert.equal(inbox.total, folder.count);
assert.equal(inbox.total, 10);
assert(inbox.members.every((m) => m.mailbox === 'INBOX'));
console.log(
  'Saved search IDs, fields, tags, folders, hidden counts, sender rules, suggestions and 54 search comparisons passed.',
);

// The phone searches a per-account offline cache. Body and attachment settings
// should affect matching, suggestions and saved views, never the reader text.
globalThis.__MV_PHONE__ = true;
const phone = createDemoBackend({ initialSettings: { 'mailvault-settings': { state: {} } } });
const apply = (patch) => {
  const snapshot = phone.exportState();
  Object.assign(snapshot.settings['mailvault-settings'].state, patch);
  phone.restoreState(snapshot);
};
const call = (method, params) => phone.invoke('daemon_rpc', { method, params });
async function find(query, location = 'local', targets = scope) {
  const request = { location, query, targets };
  let matches;
  const off = phone.on('mail-search-progress', ({ payload }) => {
    matches = payload.rows;
  });
  await call('mail_search_start', request);
  off();
  assert.ok(matches);
  const saved = await call('views.evaluate', { accounts, def: searchDefinition(request, [], []) });
  assert.deepEqual(keys(saved.rows), keys(matches), query + ' in ' + location);
  return matches;
}
// Rehydrate the earlier desktop fixture as an existing mobile review session.
apply({});
assert.equal((await find('warmer')).length, 2);
assert.equal((await find('cobblestone'))[0].from.name, 'Harbour House');
assert.equal((await find('cobblestone', 'server')).length, 0);
assert.equal((await find('cobblestone', 'all')).length, 1);
assert.equal((await find('MailVault demo')).length, 0, 'Phone PDF text should stay unindexed');
apply({ searchIndexAttachments: false, searchIndexBodies: false });
assert.equal((await find('warmer')).length, 0);
assert.equal((await find('warmer', 'server')).length, 2);
assert.equal((await find('warmer', 'all')).length, 2);
assert.equal((await find('cobblestone')).length, 0);
assert.equal((await call('search.suggest', { prefix: 'cobble' })).length, 0);
const byName = await find('Ana Brandt');
assert.ok(byName.some((row) => row.text.includes('warmer')));
apply({ searchIndexAttachments: true, billingProfile: { premiumAccess: false } });
assert.equal((await find('cobblestone')).length, 0);
apply({ billingProfile: { premiumAccess: true } });
assert.equal((await find('cobblestone')).length, 1);
assert.ok((await call('search.suggest', { prefix: 'cobble' })).some((hit) => hit.term === 'cobblestone'));
const studio = scope[0].accountId;
const request = [{ accountId: studio, localMailboxes: ['Clients/Skewer'] }];
assert.equal((await find('Proof notes for Friday run', 'local', request)).length, 0);
apply({ demoOfflineWindows: { [studio]: '6m' }, demoOfflineSince: { [studio]: 0 } });
assert.equal((await find('Proof notes for Friday run', 'local', request)).length, 1);
apply({ demoOfflineWindows: { [studio]: '1m' } });
assert.equal((await find('Proof notes for Friday run', 'local', request)).length, 0);
assert.equal((await find('Proof notes for Friday run', 'server', request)).length, 1);
console.log(
  'Mobile body, attachment, Premium, suggestion, saved view, reader, server and cache checks passed.',
);
