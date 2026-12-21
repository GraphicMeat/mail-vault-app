import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoBackend } from '../backend.js';

describe('demo mailbox backend', () => {
  it('only delivers requested interactive lessons until reset', async () => {
    const backend = createDemoBackend({ interactiveLessons: true });
    const call = (method, params) => backend.invoke('daemon_rpc', { method, params });
    expect(await call('lifecycle.sync')).toEqual({ rows: [] });
    const lesson = await call('lifecycle.deliver_tip', { n: 22 });
    expect(lesson).toMatchObject({ id: 'tip:22', rows: [{ id: 'tip:22', picked: true }] });
    expect(await call('lifecycle.sync')).toEqual({ rows: lesson.rows });
    backend.reset();
    expect(await call('lifecycle.sync')).toEqual({ rows: [] });
  });
  it('answers unread rows from the supplied projection without saving demo settings', async () => {
    const backend = createDemoBackend();
    const before = await backend.invoke('read_settings_json');
    const result = await backend.invoke('daemon_rpc', { method: 'counts.unread', params: {
      op: 'rows', baseline: { a: 2, b: 3 }, presentation: {
        accounts: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }],
        hiddenAccounts: { b: true }, displayNames: { a: 'Preferred' }, accountOrder: ['b', 'a'],
      },
    } });
    expect(result).toEqual({ counts: { a: 2, b: 3 }, rows: [{ id: 'a', label: 'Preferred', unread: 2 }],
      total: 2, wrote: false });
    expect(await backend.invoke('read_settings_json')).toBe(before);
  });
  it('labels complete, partial fallback and unavailable cache recounts in demo replies', async () => {
    const backend = createDemoBackend();
    const accountId = backend.accounts[0].id;
    const call = params => backend.invoke('daemon_rpc', { method: 'counts.unread', params });
    const base = { op: 'recountCache', accountId, baseline: { [accountId]: 5 },
      presentation: { accounts: [{ id: accountId, name: 'Demo' }] } };
    const complete = await call({ ...base, preferredRows: {
      emails: [{ uid: 1, flags: [] }], totalEmails: 1,
    } });
    const partial = await call({ ...base, preferredRows: {
      emails: [{ uid: 1, flags: [] }], totalEmails: 500,
    }, arrivalCount: 2 });
    const unavailable = await call({ ...base, preferredRows: {
      emails: [{ uid: 1, flags: [] }], totalEmails: 500,
    } });
    expect([complete.recountSource, partial.recountSource, unavailable.recountSource])
      .toEqual(['complete', 'arrivalFallback', 'none']);
    expect([complete.wrote, partial.wrote, unavailable.wrote]).toEqual([true, true, false]);
  });

  it('keeps native refresh receipts observable without claiming provider work in the browser', async () => {
    const backend = createDemoBackend({ now: () => 12345 });
    const call = (method, params = {}) => backend.invoke('daemon_rpc', { method, params });
    const dormant = await call('sync.refresh_status');
    expect(dormant.automaticEnabled).toBe(false);
    expect(dormant.receipts).toEqual([]);
    expect(await call('sync.context', {
      launchId: 'demo-launch', revision: 1, phase: 'resume', view: null,
    })).toMatchObject({ accepted: true, revision: 1 });
    const first = await call('sync.refresh', { requestId: 'demo-refresh', reason: 'manual' });
    expect(first.receipt).toMatchObject({ requestId: 'demo-refresh', status: 'failed',
      errorKey: 'errors.syncUnavailable', accountResults: [], completedAt: 12345 });
    expect(await call('sync.refresh', { requestId: 'demo-refresh', reason: 'manual' }))
      .toEqual(first);
    expect(await call('sync.refresh_status', { requestId: 'demo-refresh' }))
      .toMatchObject({ found: true, receipts: [first.receipt], lastRefreshTime: 12345 });
    expect(await call('sync.refresh_status', { requestId: 'missing' }))
      .toMatchObject({ found: false, receipts: [] });
  });

  it('answers native observation tags conservatively without inventing cache proof', async () => {
    const backend = createDemoBackend();
    const call = (method, params) => backend.invoke('daemon_rpc', { method, params });
    const accountId = backend.accounts[0].id;
    expect(await call('sync.probe', { op: 'check', accountId, mailbox: 'INBOX' }))
      .toEqual({ unchanged: false, reason: 'probe-failed' });
    expect(await call('sync.probe', { op: 'mark', accountId, mailbox: 'INBOX', ticket: 1 }))
      .toEqual({ marked: false });
    expect(await call('sync.probe', { op: 'invalidate', accountId }))
      .toEqual({ invalidated: true });
    expect(await call('folders.status', { op: 'refresh', accountId, activeMailbox: 'INBOX', mailboxes: [] }))
      .toBeNull();
    // Smart folders: the newest date of each folder, none for one the demo does not have.
    const { activity } = await call('folders.activity', { accountId, mailboxes: [{ path: 'INBOX' }, { path: 'Nowhere' }] });
    expect(Object.keys(activity)).toEqual(['INBOX']);
    expect(activity.INBOX).toBeGreaterThan(0);
    expect(await call('folders.status', { op: 'invalidate', accountId }))
      .toEqual({ invalidated: true });
  });

  it('routes one complete account removal and leaves retired metadata removal unavailable', async () => {
    const backend = createDemoBackend();
    const call = (method, params = {}) => backend.invoke('daemon_rpc', { method, params });
    const before = (await call('accounts.list')).accounts;
    const target = before[0].id;
    await expect(call('accounts.remove', { id: target })).rejects.toThrow();
    await expect(call('accounts.replace_all', { entries: before.slice(1) })).rejects.toThrow('errors.accountsInvalid');
    expect((await call('accounts.list')).accounts.map(account => account.id)).toEqual(before.map(account => account.id));
    expect(await call('accounts.remove_local', { accountId: target }))
      .toEqual({ outcome: 'complete', accountId: target });
    expect((await call('accounts.list')).accounts.map(account => account.id))
      .toEqual(before.slice(1).map(account => account.id));
  });

  it('prepares message and authored mailto Bcc against its settings version', async () => {
    const backend = createDemoBackend();
    const call = (method, params = {}) => backend.invoke('daemon_rpc', { method, params });
    const { version } = await call('settings.get');
    const accountId = backend.accounts[0].id;
    const message = { kind: 'message', requestId: 'prep-1', expectedSettingsVersion: version, accountId,
      mode: 'replyAll', original: { header: { from: { address: 'writer@example.test' }, to: [{ address: backend.accounts[0].email }], subject: 'hello', messageId: '<original>' }, html: '<b>complete</b>' },
      presentation: { originalLabel: 'Original', dateLabel: 'today', subjectCandidate: 'Re: hello' }, threadContext: [] };
    expect(await call('compose.reply_context', message)).toMatchObject({ requestId: 'prep-1', settingsVersion: version, accountId, to: 'writer@example.test', bcc: '', subject: 'Re: hello', bodyAvailable: true });
    expect(await call('compose.reply_context', { kind: 'mailto', requestId: 'prep-2', expectedSettingsVersion: version, href: 'mailto:plus+tag@example.test?bcc=private@example.test&body=%3Cb%3E', accountId })).toMatchObject({ requestId: 'prep-2', settingsVersion: version, initialData: { to: 'plus+tag@example.test', bcc: 'private@example.test', body: '&lt;b&gt;', _prefill: true, _accountId: accountId } });
    await expect(call('compose.reply_context', { ...message, expectedSettingsVersion: version + 1 })).rejects.toThrow('errors.settingsConflict');
  });

  it('persists draft identity, complete revisions, reopen and terminal discard', async () => {
    const backend = createDemoBackend();
    const accountId = backend.accounts[0].id;
    const call = (method, params = {}) => backend.invoke('daemon_rpc', { method, params });
    const request = { draftId: 'demo-d', revision: 1, accountId, fromAddress: 'me@example.test', displayName: 'Me', snippet: '', snapshot: { to: '', cc: '', bcc: '', subject: 'draft', html: '<p>text</p>', text: 'text', inReplyTo: '', references: '', attachments: [{ filename: 'empty', contentType: 'text/plain', content: '' }] } };
    const saved = await call('drafts.save', request);
    expect(saved).toMatchObject({ draftId: 'demo-d', revision: 1, disposition: 'saved', cleanup: 'complete' });
    expect(await call('drafts.save', request)).toMatchObject({ uid: saved.uid, disposition: 'unchanged' });
    const reordered = { ...request, snapshot: Object.fromEntries(Object.entries(request.snapshot).reverse()) };
    reordered.snapshot.attachments = request.snapshot.attachments.map(attachment => Object.fromEntries(Object.entries(attachment).reverse()));
    expect(await call('drafts.save', reordered)).toMatchObject({ uid: saved.uid, disposition: 'unchanged' });
    await expect(call('drafts.save', { ...request, snapshot: { ...request.snapshot, html: 'conflict' } })).rejects.toThrow();
    const restored = createDemoBackend(); restored.restoreState(JSON.parse(JSON.stringify(backend.exportState())));
    const restoredCall = (method, params = {}) => restored.invoke('daemon_rpc', { method, params });
    expect((await restoredCall('drafts.list', { draftId: 'demo-d', includeContent: true })).drafts[0]).toMatchObject({ draftId: 'demo-d', eml: { html: '<p>text</p>', attachments: [{ content: '' }] } });
    const moved = await restoredCall('drafts.save', { ...request, revision: 2, accountId: backend.accounts[1].id, snapshot: { ...request.snapshot, html: '' } });
    expect(moved.accountId).toBe(backend.accounts[1].id);
    expect((await restoredCall('drafts.list')).drafts.filter(r => r.draftId === 'demo-d')).toHaveLength(1);
    expect(await restoredCall('drafts.discard', { draftId: 'demo-d' })).toMatchObject({ discarded: true, cleanup: 'complete' });
    const reloaded = createDemoBackend(); reloaded.restoreState(JSON.parse(JSON.stringify(restored.exportState())));
    await expect(reloaded.invoke('daemon_rpc', { method: 'drafts.save', params: request })).rejects.toThrow();
    expect(await reloaded.invoke('daemon_rpc', { method: 'drafts.list', params: { draftId: 'demo-d', includeContent: true } })).toMatchObject({ drafts: [], terminal: true });
  });

  it('keeps attachment order significant when comparing the same draft revision', async () => {
    const backend = createDemoBackend();
    const request = { draftId: 'ordered-demo', revision: 1, accountId: backend.accounts[0].id, fromAddress: 'me@example.test', displayName: 'Me', snippet: '', snapshot: { to: '', cc: '', bcc: '', subject: '', html: '', text: '', inReplyTo: '', references: '', attachments: [{ filename: 'first', contentType: 'text/plain', content: 'one' }, { filename: 'second', contentType: 'text/plain', content: 'two' }] } };
    const save = params => backend.invoke('daemon_rpc', { method: 'drafts.save', params });
    await save(request);
    await expect(save({ ...request, snapshot: { ...request.snapshot, attachments: [...request.snapshot.attachments].reverse() } })).rejects.toThrow('Draft revision conflict');
    await expect(save({ ...request, snapshot: { ...request.snapshot, attachments: [{ ...request.snapshot.attachments[0], content: 'changed' }, request.snapshot.attachments[1]] } })).rejects.toThrow('Draft revision conflict');
  });

  it('conditionally retains newer drafts and refuses malformed cleanup bounds', async () => {
    const backend = createDemoBackend(); const accountId = backend.accounts[0].id;
    const call = (method, params) => backend.invoke('daemon_rpc', { method, params });
    const request = { draftId: 'conditional-demo', revision: 2, accountId, fromAddress: 'me@example.test', displayName: 'Me', snippet: '', snapshot: { to: '', cc: '', bcc: '', subject: 'newer', html: '<p>two</p>', text: 'two', inReplyTo: '', references: '', attachments: [] } };
    await call('drafts.save', request);
    expect(await call('drafts.discard', { draftId: request.draftId, throughRevision: 1 })).toMatchObject({ discarded: false, skipped: true, reason: 'newer_revision', newerRevision: 2 });
    await expect(call('drafts.discard', { draftId: request.draftId, throughRevision: '2' })).rejects.toThrow();
    expect((await call('drafts.list', { draftId: request.draftId, includeContent: true })).drafts[0].eml.html).toBe('<p>two</p>');
  });

  it('seeds three fictional accounts with nested mailboxes and mixed custody', () => {
    const backend = createDemoBackend();
    const state = backend.snapshot();

    expect(state.accounts).toHaveLength(3);
    expect(state.accounts.map(account => account.email)).toEqual([
      'rowan@primecut.studio',
      'rowan.marsh@gmail.com',
      'accounts@primecut.studio',
    ]);
    expect(state.mailboxes.some(mailbox => mailbox.path === 'Clients')).toBe(true);
    expect(state.messages.some(message => message.custody === 'server')).toBe(true);
    expect(state.messages.some(message => message.custody === 'both')).toBe(true);
    expect(state.messages.some(message => message.custody === 'local-only')).toBe(true);
    expect(state.messages).toHaveLength(300);
    state.accounts.forEach(account => {
      const accountMessages = state.messages.filter(message => message.accountId === account.id);
      expect(accountMessages).toHaveLength(100);
      expect(new Set(accountMessages.map(message => new Date(message.date).getUTCMonth())).size).toBe(12);
      expect(new Set(accountMessages.map(message => new Date(message.date).getUTCFullYear())).size).toBeGreaterThanOrEqual(4);
      expect(accountMessages.every(message => message.serverPresent || message.vaultPresent)).toBe(true);
    });
    expect(state.messages.filter(message => message.accountId === state.accounts[0].id && message.mailbox === 'INBOX').length).toBeGreaterThanOrEqual(70);
    expect(new Set(state.messages.map(message => message.messageId)).size).toBe(state.messages.length);
    const primaryMonths = new Set(state.messages.filter(message => message.accountId === state.accounts[0].id && message.mailbox === 'INBOX').map(message => new Date(message.date).getUTCMonth()));
    const years = new Set(state.messages.map(message => new Date(message.date).getUTCFullYear()));
    expect(primaryMonths.size).toBe(12);
    expect(years.size).toBeGreaterThanOrEqual(4);
    expect(state.messages.every(message => new Date(message.date).getTime() <= Date.now())).toBe(true);
  });

  it('seeds readable long threads and self-contained multipart newsletters', async () => {
    const backend = createDemoBackend();
    const state = backend.snapshot();
    const threadRows = state.messages.filter(message => message.threadId === 'brand-refresh');
    expect(threadRows).toHaveLength(10);
    expect(threadRows.filter(message => message.mailbox === 'INBOX')).toHaveLength(5);
    expect(threadRows.slice(1).every((message, index) => message.inReplyTo === threadRows[index].messageId)).toBe(true);
    expect(threadRows.slice(1).every((message) => message.references.length >= 1)).toBe(true);
    expect(threadRows[9].references).toHaveLength(9);

    const newsletters = state.messages.filter(message => message.from?.address?.endsWith('@newsletter.example'));
    expect(newsletters).toHaveLength(12);
    expect(newsletters.every(message => message.rawSource.includes('multipart/alternative') && message.rawSource.includes('<h1'))).toBe(true);
    expect(new Set(newsletters.map(message => backend.snapshot().messages.find(row => row.messageId === message.messageId)?.html)).size).toBe(12);
    const classifications = await backend.invoke('daemon_rpc', { method: 'classification.results', params: { accountId: state.accounts[0].id } });
    expect(classifications).toEqual(expect.arrayContaining([expect.objectContaining({ classification: expect.objectContaining({ category: 'newsletter' }) })]));
  });

  it('round-trips an HTML newsletter through the simulated vault', async () => {
    const backend = createDemoBackend();
    const newsletter = backend.snapshot().messages.find(message => message.from?.address?.endsWith('@newsletter.example'));
    await backend.invoke('maildir_store', { accountId: newsletter.accountId, mailbox: 'Archive', uid: 990001, rawSourceBase64: newsletter.rawSourceBase64, flags: ['archived'] });
    const stored = await backend.invoke('maildir_read', { accountId: newsletter.accountId, mailbox: 'Archive', uid: 990001 });
    expect(stored.text).toContain(newsletter.text.split('\n')[0]);
    expect(stored.html).toContain('<h1');
  });

  it('keeps long-thread attachment bytes through a vault round trip', async () => {
    const backend = createDemoBackend();
    const source = backend.snapshot().messages.find(message => message.threadId === 'brand-refresh' && message.attachments.length);
    await backend.invoke('maildir_store', { accountId: source.accountId, mailbox: 'Archive', uid: 990002, rawSourceBase64: source.rawSourceBase64, flags: ['archived'] });
    const stored = await backend.invoke('maildir_read_attachment', { accountId: source.accountId, mailbox: 'Archive', uid: 990002, attachmentIndex: 0 });
    expect(typeof stored).toBe('string');
    expect(stored.length).toBeGreaterThan(50);
  });

  it('archives a server message and then removes only the server copy', async () => {
    const backend = createDemoBackend();
    const target = backend.snapshot().messages.find(message => message.custody === 'server');

    await backend.invoke('maildir_store', {
      accountId: target.accountId,
      mailbox: target.mailbox,
      uid: target.uid,
      rawSourceBase64: target.rawSourceBase64,
      flags: ['archived'],
    });
    await expect(backend.invoke('maildir_exists', {
      accountId: target.accountId,
      mailbox: target.mailbox,
      uid: target.uid,
    })).resolves.toBe(true);

    await backend.invoke('imap_delete_email', {
      account: target.account,
      mailbox: target.mailbox,
      uid: target.uid,
      mode: 'permanent',
    });

    const after = backend.snapshot().messages.find(message => message.id === target.id);
    expect(after.custody).toBe('local-only');
    expect(after.serverPresent).toBe(false);
    expect(after.vaultPresent).toBe(true);
  });

  it('answers the vault registry reads in the daemon shape: uid sets, and light rows without bodies', async () => {
    const backend = createDemoBackend();
    const target = backend.snapshot().messages.find(message => message.custody === 'server');
    await backend.invoke('maildir_store', { accountId: target.accountId, mailbox: target.mailbox, uid: target.uid, rawSourceBase64: target.rawSourceBase64, flags: ['archived'] });
    // The app's path: a DAEMON_OWNED name arrives as daemon_rpc.
    const sets = await backend.invoke('daemon_rpc', { method: 'vault_uid_sets', params: { accountId: target.accountId, mailbox: target.mailbox } });
    expect(sets.saved).toContain(target.uid);
    expect(sets.archived).toContain(target.uid);
    expect([...sets.saved].sort((a, b) => a - b)).toEqual(sets.saved);

    const rows = await backend.invoke('daemon_rpc', { method: 'vault_light_rows', params: { accountId: target.accountId, mailbox: target.mailbox, uids: [target.uid, 987654321] } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ uid: target.uid, isArchived: true });
    expect(typeof rows[0].snippet).toBe('string');
    expect(rows[0]).not.toHaveProperty('text');
    expect(rows[0]).not.toHaveProperty('html');
    await backend.invoke('vault_apply_flags', { accountId: target.accountId, mailbox: target.mailbox, changes: [{ uid: target.uid, flags: ['\\Seen'] }] });
    const [seen] = await backend.invoke('vault_light_rows', { accountId: target.accountId, mailbox: target.mailbox, uids: [target.uid] });
    expect(seen.flags).toEqual(expect.arrayContaining(['seen', '\\Seen']));
    const all = await backend.invoke('vault_light_rows', { accountId: target.accountId, mailbox: target.mailbox });
    expect(all.map(row => row.uid)).toEqual(sets.saved);
  });

  it('sends a message into the simulated outbox and Sent mailbox', async () => {
    const backend = createDemoBackend();
    const account = backend.snapshot().accounts[0];
    const result = await backend.invoke('smtp_send_email', {
      account,
      email: { to: 'nell@smokehouse.design', subject: 'A demo reply', text: 'Thanks!' },
      sentMailbox: 'Sent',
    });

    expect(result).toMatchObject({ success: true, simulated: true });
    expect(backend.snapshot().messages.some(message => message.subject === 'A demo reply' && message.mailbox === 'Sent')).toBe(true);
    const sent = backend.snapshot().messages.find(message => message.subject === 'A demo reply');
    expect(sent.to).toEqual([{ name: '', address: 'nell@smokehouse.design' }]);
    expect(new Date(sent.date).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('supports native receipt cleanup during demo account removal', async () => {
    const backend = createDemoBackend();
    await expect(backend.invoke('daemon_rpc', { method: 'compose.receipts.remove_account', params: { accountId: 'demo' } }))
      .resolves.toMatchObject({ removed: 0, simulated: true });
  });

  // Compose sends through the daemon's two RPCs (handlers/compose.rs): the
  // demo answers them the way the daemon does, so Send works on the website.
  it('stages a copy, sends it, and drops the copy once Sent holds the message', async () => {
    const backend = createDemoBackend();
    const account = backend.snapshot().accounts[0];
    const appended = [];
    backend.on('send-server-append-complete', event => appended.push(event.payload));
    const email = { to: 'nell@smokehouse.design', subject: 'A staged demo reply', text: 'Thanks!' };
    const rpc = (method, params) => backend.invoke('daemon_rpc', { method, params });

    const staged = await rpc('compose.stage', { accountId: account.id, account, email, mailbox: 'Sent', snippet: 'Thanks!' });
    expect(staged.messageId).toMatch(/^<.+>$/);
    expect(staged.entry).toMatchObject({ uid: staged.uid, source: 'local_draft', message_id: staged.messageId, snippet: 'Thanks!' });
    const stagedRow = () => backend.snapshot().messages.find(m => m.accountId === account.id && m.mailbox === 'Sent' && m.uid === staged.uid);
    expect(stagedRow()?.vaultPresent).toBe(true);

    const sent = await rpc('compose.send', {
      accountId: account.id, account, email, mailbox: 'Sent', uid: staged.uid, messageId: staged.messageId, sentMailbox: 'Sent',
    });
    expect(sent).toMatchObject({ success: true, entry: { uid: staged.uid, source: 'local_sent', flags: ['archived', 'seen'] } });
    expect(stagedRow()?.vaultPresent).toBe(false);
    expect(backend.snapshot().messages.some(m => m.subject === 'A staged demo reply' && m.mailbox === 'Sent' && m.serverPresent)).toBe(true);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ accountId: account.id, ok: true });
    expect(`<${String(appended[0].messageIdHeader).replace(/^<|>$/g, '')}>`).toBe(staged.messageId);
  });

  it('searches server-only mail and returns simulated transfer and classification data', async () => {
    const backend = createDemoBackend();
    const account = backend.snapshot().accounts[0];
    await expect(backend.invoke('imap_search_emails', { account, mailbox: 'INBOX', query: 'workspace' })).resolves.toMatchObject({ total: 1 });
    await expect(backend.invoke('get_transfer_stats')).resolves.toMatchObject({ accounts: expect.any(Object) });
    await expect(backend.invoke('daemon_rpc', { method: 'classification.summary', params: { accountId: account.id } })).resolves.toMatchObject({ total: expect.any(Number), by_category: expect.any(Object) });
  });

  it('drops deleted mail from Email Cleanup, even when the vault kept a copy', async () => {
    const backend = createDemoBackend();
    const account = backend.accounts[0];
    const rpc = method => backend.invoke('daemon_rpc', { method, params: { accountId: account.id } });
    const before = await rpc('classification.results');
    const target = before.find(row => backend.snapshot().messages.find(m => m.messageId === row.messageId && m.accountId === account.id)?.vaultPresent) || before[0];
    const total = (await rpc('classification.summary')).total;

    await backend.invoke('bulk_delete_emails', { accountId: account.id, accountJson: JSON.stringify(account), mailbox: target.mailbox, uids: [target.uid], bin: false });

    expect((await rpc('classification.results')).some(row => row.messageId === target.messageId)).toBe(false);
    expect((await rpc('classification.summary')).total).toBe(total - 1);
  });

  it('keeps cleanup, backup and learning state meaningful after a user change', async () => {
    const backend = createDemoBackend();
    const account = backend.accounts[0];
    const results = await backend.invoke('daemon_rpc', { method: 'classification.results', params: { accountId: account.id } });
    expect(results[0]).toMatchObject({ from: expect.any(String), classification: { confidence: expect.any(Number) } });
    await backend.invoke('daemon_rpc', { method: 'classification.override', params: { accountId: account.id, messageId: results[0].messageId, category: 'personal', action: 'review' } });
    expect((await backend.invoke('daemon_rpc', { method: 'classification.results', params: { accountId: account.id } })).find(row => row.messageId === results[0].messageId).classification).toMatchObject({ category: 'personal', action: 'review' });
    const backup = await backend.invoke('backup_status', { accountId: account.id });
    expect(backup).toMatchObject({ folders: expect.any(Array), total_server: expect.any(Number), total_app: expect.any(Number), external_available: false });
    const stats = await backend.invoke('get_transfer_stats', { accountId: account.id });
    expect(Object.keys(stats.accounts[account.id].days)).toHaveLength(7);
  });

  it('learns a rule from a correction and exports and imports rules like the daemon', async () => {
    const backend = createDemoBackend();
    const account = backend.accounts[0];
    const rpc = (method, params = {}) => backend.invoke('daemon_rpc', { method, params: { accountId: account.id, ...params } });
    const learned = await rpc('learning.record_correction', {
      email: { messageId: '<d1@shop.example>', from: 'Shop <news@shop.example>', subject: 'Deals' },
      correction: { originalCategory: 'personal', correctedCategory: 'promotional', correctedAction: 'archive' },
    });
    expect(learned).toMatchObject({ correctionSaved: true, ruleGenerated: true, rule: { pattern: { fromDomain: 'shop.example' }, category: 'promotional' } });
    const stats = await rpc('learning.stats');
    expect(stats).toMatchObject({ rulesCount: 1, correctionsCount: 1, totalCorrected: 1 });
    expect(stats.accuracyRate).toBeLessThan(1);
    await rpc('learning.save_rule', { rule: { ...learned.rule, action: 'keep' } });
    expect((await rpc('learning.rules'))[0].action).toBe('keep');
    const { payload, json } = await rpc('learning.export');
    expect(JSON.parse(json)).toEqual(payload);
    expect(await rpc('learning.import', { data: payload })).toEqual({ valid: true, imported: 0 });
    expect(await rpc('learning.import', { data: { rules: [] } })).toMatchObject({ valid: false, errorKey: 'svc.ruleExporter.invalidFormatMissingVersionRules' });
    await rpc('learning.delete_rule', { ruleId: learned.rule.id });
    expect(await rpc('learning.rules')).toEqual([]);
  });

  it('persists staged local drafts, keeps immutable capsules, and updates moved mailbox identity', async () => {
    const backend = createDemoBackend();
    const account = backend.snapshot().accounts[0];
    const raw = btoa('From: rowan@primecut.studio\nTo: nell@smokehouse.design\nSubject: Staged draft\n\nA browser-only draft');
    await backend.invoke('maildir_store', { accountId: account.id, mailbox: 'Drafts', uid: 900001, rawSourceBase64: raw, flags: ['draft', 'seen'] });
    expect(backend.snapshot().messages.some(message => message.uid === 900001 && message.vaultPresent)).toBe(true);
    await backend.invoke('imap_move_emails', { accountId: account.id, sourceMailbox: 'Drafts', targetMailbox: 'Archive', uids: [900001] });
    expect(backend.snapshot().messages.find(message => message.uid === 900001)).toMatchObject({ mailbox: 'Archive', _mailbox: 'Archive' });
    const listed = await backend.invoke('daemon_rpc', { method: 'snapshot.list', params: { accountId: account.id } });
    const filename = listed[0].filename;
    const before = await backend.invoke('daemon_rpc', { method: 'snapshot.load', params: { accountId: account.id, filename } });
    await backend.invoke('maildir_delete', { accountId: account.id, mailbox: 'Archive', uid: 900001 });
    const after = await backend.invoke('daemon_rpc', { method: 'snapshot.load', params: { accountId: account.id, filename } });
    expect(after).toEqual(before);
  });

  it('reset returns a fresh isolated state and never reports unsupported external work as success', async () => {
    const backend = createDemoBackend();
    const baseline = backend.snapshot();
    await backend.invoke('imap_delete_email', {
      account: baseline.accounts[0], mailbox: 'INBOX', uid: baseline.messages[0].uid, mode: 'permanent',
    });

    await expect(backend.invoke('oauth2_auth_url', { email: 'visitor@example.com', provider: 'google' }))
      .rejects.toMatchObject({ code: 'DEMO_UNSUPPORTED' });
    backend.reset();
    expect(backend.snapshot().messages).toEqual(baseline.messages);
  });

  it('answers the MBOX import options: a probe, and label mode filing to the fallback folder', async () => {
    const backend = createDemoBackend();
    const account = backend.accounts[0];
    const sourcePath = 'browser-sample/mailvault-demo.mbox';
    const probe = await backend.invoke('daemon_rpc', { method: 'mbox_probe', params: { sourcePath, accountId: account.id } });
    expect(probe).toMatchObject({ bytes: expect.any(Number), hasLabels: false, foldersKnown: true, sampledMessages: expect.any(Number) });

    const result = await backend.invoke('daemon_rpc', { method: 'import_mbox', params: {
      sourcePath, accountId: account.id, mode: 'local', mailbox: 'Archive', fallbackMailbox: 'Archive', useLabels: true,
    } });
    expect(result).toMatchObject({ emailCount: 1, skippedCount: 0, accountId: account.id, mailbox: 'Archive', folders: [{ mailbox: 'Archive', imported: 1, skipped: 0 }] });
    expect(backend.snapshot().messages.some(row => row.accountId === account.id && row.mailbox === 'Archive' && row.subject === 'Imported sample MBOX message')).toBe(true);
  });

  // Mode 1 is a daemon job that answers at once and reports by events; the
  // demo runs a short simulated one with the same routes, shapes and codes.
  describe('an MBOX upload to the server', () => {
    const sourcePath = 'browser-sample/mailvault-demo.mbox';
    let backend;
    let account;
    let events;
    const rpc = (method, params) => backend.invoke('daemon_rpc', { method, params });
    const last = () => events[events.length - 1];
    const run = () => vi.advanceTimersByTime(10_000);

    beforeEach(() => {
      vi.useFakeTimers();
      backend = createDemoBackend();
      account = backend.accounts[0];
      events = [];
      backend.on('mbox-import-progress', ({ payload }) => events.push(payload));
    });
    afterEach(() => { vi.useRealTimers(); });

    it('starts at once, reports progress with the daemon\'s shape, and ends with a server copy in the target folder', async () => {
      const started = await rpc('import_mbox', { sourcePath, accountId: account.id, mode: 'server', mailbox: 'Clients', useLabels: false });
      expect(started).toEqual({ jobId: expect.stringMatching(/^[A-Za-z0-9-]{1,64}$/), started: true });
      expect(last()).toMatchObject({ mode: 'server', jobId: started.jobId, accountId: account.id, fileName: 'mailvault-demo.mbox', active: true, state: 'running' });
      const { jobs } = await rpc('mbox_upload_status', {});
      expect(jobs).toEqual([expect.objectContaining({ jobId: started.jobId, live: true, active: true, state: 'running' })]);

      run();
      const done = last();
      expect(done).toMatchObject({ mode: 'server', jobId: started.jobId, active: false, state: 'done', uploadedCount: 1, skippedCount: 0, failedCount: 0, foldersChanged: false, etaSeconds: null });
      expect(done.bytesDone).toBe(done.bytesTotal);
      // Every running event before it moved forward on bytes.
      const bytes = events.map(e => e.bytesDone);
      expect([...bytes].sort((a, b) => a - b)).toEqual(bytes);
      const row = backend.snapshot().messages.find(m => m.accountId === account.id && m.mailbox === 'Clients' && m.subject === 'Uploaded sample MBOX message');
      expect(row).toMatchObject({ custody: 'both' });
      await expect(rpc('mbox_upload_status', {})).resolves.toEqual({ jobs: [] });
    });

    it('pauses, resumes, and holds one upload per account', async () => {
      const { jobId } = await rpc('import_mbox', { sourcePath, accountId: account.id, mode: 'server', mailbox: 'INBOX', useLabels: false });
      await expect(rpc('import_mbox', { sourcePath, accountId: account.id, mode: 'server', mailbox: 'INBOX', useLabels: false }))
        .rejects.toThrow(new RegExp(`^E_MBOX_UPLOAD_RUNNING: ${jobId}$`));

      await expect(rpc('mbox_upload_pause', { jobId })).resolves.toEqual({ jobId, paused: true });
      expect(last()).toMatchObject({ jobId, active: true, state: 'paused', paused: true });
      const held = events.length;
      run();
      expect(events).toHaveLength(held);
      expect((await rpc('mbox_upload_status', {})).jobs[0]).toMatchObject({ state: 'paused', live: true });

      await expect(rpc('mbox_upload_resume', { jobId })).resolves.toEqual({ jobId, resumed: true, restarted: false });
      expect(last()).toMatchObject({ state: 'running', paused: false });
      run();
      expect(last()).toMatchObject({ active: false, state: 'done', uploadedCount: 1 });
    });

    it('a cancel keeps a journal to resume or discard, and a fresh start of that file is refused as resumable', async () => {
      const { jobId } = await rpc('import_mbox', { sourcePath, accountId: account.id, mode: 'server', mailbox: 'INBOX', useLabels: false });
      await expect(rpc('mbox_upload_cancel', { jobId })).resolves.toEqual({ jobId, cancelled: true });
      expect(last()).toMatchObject({ jobId, active: false, state: 'cancelled' });
      expect((await rpc('mbox_upload_status', {})).jobs).toEqual([expect.objectContaining({ jobId, live: false, active: false, state: 'cancelled' })]);
      await expect(rpc('import_mbox', { sourcePath, accountId: account.id, mode: 'server', mailbox: 'INBOX', useLabels: false }))
        .rejects.toThrow(new RegExp(`^E_MBOX_UPLOAD_RESUMABLE: ${jobId}$`));

      await expect(rpc('mbox_upload_discard', { jobId })).resolves.toEqual({ jobId, discarded: true });
      // A journal with no worker: the daemon's bare event, so the chip drops the row.
      expect(last()).toEqual({ mode: 'server', jobId, state: 'discarded', active: false });
      await expect(rpc('mbox_upload_status', {})).resolves.toEqual({ jobs: [] });
      for (const method of ['mbox_upload_pause', 'mbox_upload_resume', 'mbox_upload_cancel', 'mbox_upload_discard']) {
        await expect(rpc(method, { jobId })).rejects.toThrow(new RegExp(`^E_MBOX_UPLOAD_NOT_FOUND: ${jobId}$`));
      }
      // Nothing was uploaded by the cancelled run, and a new one starts.
      expect(backend.snapshot().messages.some(m => m.subject === 'Uploaded sample MBOX message')).toBe(false);
      await expect(rpc('import_mbox', { sourcePath, accountId: account.id, mode: 'server', mailbox: 'INBOX', useLabels: false }))
        .resolves.toMatchObject({ started: true });
    });

    it('a cancelled upload resumes from its journal', async () => {
      const { jobId } = await rpc('import_mbox', { sourcePath, accountId: account.id, mode: 'server', mailbox: 'INBOX', useLabels: false });
      await rpc('mbox_upload_cancel', { jobId });
      await expect(rpc('mbox_upload_resume', { jobId, sourcePath })).resolves.toEqual({ jobId, resumed: true, restarted: false });
      expect(last()).toMatchObject({ jobId, active: true, state: 'running' });
      run();
      expect(last()).toMatchObject({ jobId, active: false, state: 'done', uploadedCount: 1 });
    });

    it('reset forgets every upload and its timers', async () => {
      await rpc('import_mbox', { sourcePath, accountId: account.id, mode: 'server', mailbox: 'INBOX', useLabels: false });
      backend.reset();
      const before = events.length;
      run();
      expect(events).toHaveLength(before);
      await expect(rpc('mbox_upload_status', {})).resolves.toEqual({ jobs: [] });
    });
  });

  // Move folder: the daemon job's plan, start and controls, with its event shape.
  describe('a folder move', () => {
    let backend;
    let src;
    let dst;
    let events;
    const rpc = (method, params) => backend.invoke('daemon_rpc', { method, params });
    const last = () => events[events.length - 1];
    const run = () => vi.advanceTimersByTime(10_000);
    const rows = (accountId, mailbox) => backend.snapshot().messages.filter(m => m.accountId === accountId && m.mailbox === mailbox && m.custody !== 'local-only');

    beforeEach(() => {
      vi.useFakeTimers();
      backend = createDemoBackend();
      [src, dst] = backend.accounts.map(a => a.id);
      events = [];
      backend.on('folder-move-progress', ({ payload }) => events.push(payload));
    });
    afterEach(() => { vi.useRealTimers(); });

    it('plans from the folder lists, the picked folder as the parent', async () => {
      await expect(rpc('folder_move.plan', { sourceAccountId: src, sourcePath: 'Clients/Skewer', destAccountId: dst, destPath: 'Archive' }))
        .resolves.toEqual({ items: [{ src: 'Clients/Skewer', dest: 'Archive/Skewer', container: false }], fastRename: null, refusal: null, cached: true });
      await expect(rpc('folder_move.plan', { sourceAccountId: src, sourcePath: 'INBOX', destAccountId: dst, destPath: 'Archive' }))
        .resolves.toMatchObject({ items: [], refusal: 'E_FOLDER_MOVE_RESERVED' });
      await expect(rpc('folder_move.plan', { sourceAccountId: src, sourcePath: 'Clients', destAccountId: src, destPath: 'Clients/Skewer' }))
        .resolves.toMatchObject({ refusal: 'E_FOLDER_MOVE_INTO_ITSELF' });
      await expect(rpc('folder_move.start', { sourceAccountId: src, sourcePath: 'Sent', destAccountId: dst, destPath: null }))
        .rejects.toThrow(/^E_FOLDER_MOVE_RESERVED$/);
    });

    it('copies the folder to the other account, then puts the original under Trash', async () => {
      const before = rows(src, 'Clients/Skewer').length;
      expect(before).toBeGreaterThan(0);
      const { jobId } = await rpc('folder_move.start', { sourceAccountId: src, sourcePath: 'Clients/Skewer', destAccountId: dst, destPath: 'Archive' });
      expect(jobId).toMatch(/^[A-Za-z0-9-]{1,64}$/);
      expect(last()).toMatchObject({ jobId, sourceAccountId: src, destAccountId: dst, sourcePath: 'Clients/Skewer', destPath: 'Archive', state: 'running', active: true });
      expect((await rpc('folder_move.status', {})).jobs).toEqual([expect.objectContaining({ jobId, live: true, active: true })]);

      run();
      expect(last()).toMatchObject({ jobId, state: 'done', active: false, copied: before, retired: true, retiredTo: 'Trash/Skewer', sourceKeptReason: null });
      expect(rows(dst, 'Archive/Skewer')).toHaveLength(before);
      expect(rows(src, 'Trash/Skewer')).toHaveLength(before);
      expect(rows(src, 'Clients/Skewer')).toHaveLength(0);
      await expect(rpc('folder_move.status', {})).resolves.toEqual({ jobs: [] });
    });

    it('moves within one account to the top level as one rename', async () => {
      const before = rows(src, 'Clients/Skewer').length;
      await rpc('folder_move.start', { sourceAccountId: src, sourcePath: 'Clients/Skewer', destAccountId: src, destPath: null });
      run();
      expect(last()).toMatchObject({ state: 'done', active: false, copied: 0, retired: false, retiredTo: null });
      expect(rows(src, 'Skewer')).toHaveLength(before);
    });

    it('holds one move per account, pauses, cancels to a journal, and discards it', async () => {
      const { jobId } = await rpc('folder_move.start', { sourceAccountId: src, sourcePath: 'Clients/Skewer', destAccountId: dst, destPath: 'Archive' });
      await expect(rpc('folder_move.start', { sourceAccountId: dst, sourcePath: 'Suppliers', destAccountId: src, destPath: null }))
        .rejects.toThrow(new RegExp(`^E_FOLDER_MOVE_RUNNING: ${jobId}$`));
      await expect(rpc('folder_move.pause', { jobId })).resolves.toEqual({ jobId, paused: true });
      expect(last()).toMatchObject({ jobId, state: 'paused', active: true });
      const held = events.length;
      run();
      expect(events).toHaveLength(held);

      await expect(rpc('folder_move.cancel', { jobId })).resolves.toEqual({ jobId, cancelled: true });
      expect(last()).toMatchObject({ jobId, state: 'cancelled', active: false, sourceKeptReason: 'cancelled' });
      expect((await rpc('folder_move.status', {})).jobs).toEqual([expect.objectContaining({ jobId, live: false, state: 'cancelled' })]);

      await expect(rpc('folder_move.discard', { jobId })).resolves.toEqual({ jobId, discarded: true });
      expect(last()).toMatchObject({ jobId, state: 'discarded', active: false });
      await expect(rpc('folder_move.status', {})).resolves.toEqual({ jobs: [] });
      await expect(rpc('folder_move.resume', { jobId })).rejects.toThrow(new RegExp(`^E_FOLDER_MOVE_NOT_FOUND: ${jobId}$`));
      // The source was never touched.
      expect(rows(src, 'Clients/Skewer').length).toBeGreaterThan(0);
    });

    it('a cancelled move resumes from its journal', async () => {
      const { jobId } = await rpc('folder_move.start', { sourceAccountId: src, sourcePath: 'Clients/Skewer', destAccountId: dst, destPath: 'Archive' });
      await rpc('folder_move.cancel', { jobId });
      await expect(rpc('folder_move.resume', { jobId })).resolves.toEqual({ jobId, resumed: true });
      expect(last()).toMatchObject({ jobId, state: 'running', active: true });
      run();
      expect(last()).toMatchObject({ jobId, state: 'done', active: false });
    });

    it('reset forgets every move and its timers', async () => {
      await rpc('folder_move.start', { sourceAccountId: src, sourcePath: 'Clients/Skewer', destAccountId: dst, destPath: 'Archive' });
      backend.reset();
      const before = events.length;
      run();
      expect(events).toHaveLength(before);
      await expect(rpc('folder_move.status', {})).resolves.toEqual({ jobs: [] });
    });
  });

  // Settings > Backup's "not yet in your vault": the demo counts and saves
  // with the daemon's reply shapes, and the save ends on the backup's own
  // terminal frame, which is what the row waits for.
  describe('copies not yet in the vault', () => {
    const serverOnly = (backend, accountId) => backend.snapshot().messages
      .filter(m => m.accountId === accountId && m.custody === 'server');

    it('counts server copies with no vault copy per folder, and a save puts them in the vault', async () => {
      const backend = createDemoBackend();
      const [account, other] = backend.accounts;
      const rpc = (method, params) => backend.invoke('daemon_rpc', { method, params });
      const frames = [];
      backend.on('backup-progress', ({ payload }) => frames.push(payload));
      const missing = serverOnly(backend, account.id);
      const otherMissing = serverOnly(backend, other.id).length;
      expect(missing.length).toBeGreaterThan(0);

      const counted = await rpc('vault_gap_count', { accountId: account.id });
      expect(counted).toMatchObject({ count: missing.length, vaultReachable: true, partial: false });
      expect('reason' in counted).toBe(false);
      expect(counted.byMailbox.map(f => f.mailbox).sort()).toEqual([...new Set(missing.map(m => m.mailbox))].sort());
      expect(counted.byMailbox.reduce((n, f) => n + f.count, 0)).toBe(missing.length);
      expect(counted.byMailbox.every(f => f.count > 0 && f.partial === false)).toBe(true);

      await expect(rpc('vault_gap_save', { accountId: account.id, accountJson: JSON.stringify(account) }))
        .resolves.toEqual({ runId: account.id, started: true });
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        account_id: account.id, active: false, folder: 'Complete',
        completed_emails: missing.length, errors: 0, cancelled: false, success: true,
      });
      await expect(rpc('vault_gap_count', { accountId: account.id })).resolves.toMatchObject({ count: 0, partial: false, byMailbox: [] });
      expect(serverOnly(backend, account.id)).toEqual([]);
      expect(missing.every(m => backend.snapshot().messages.find(row => row.id === m.id)?.custody === 'both')).toBe(true);
      // Only that account was saved.
      expect((await rpc('vault_gap_count', { accountId: other.id })).count).toBe(otherMissing);
    });

    it('a second save finds nothing and still ends with its frame', async () => {
      const backend = createDemoBackend();
      const account = backend.accounts[0];
      const rpc = (method, params) => backend.invoke('daemon_rpc', { method, params });
      await rpc('vault_gap_save', { accountId: account.id, accountJson: JSON.stringify(account) });
      const frames = [];
      backend.on('backup-progress', ({ payload }) => frames.push(payload));
      await expect(rpc('vault_gap_save', { accountId: account.id, accountJson: JSON.stringify(account) }))
        .resolves.toEqual({ runId: account.id, started: true });
      expect(frames).toEqual([expect.objectContaining({ account_id: account.id, active: false, completed_emails: 0, total_folders: 0 })]);
    });

    it('an account it does not know is E_ACCOUNT_NOT_FOUND on both routes', async () => {
      const backend = createDemoBackend();
      const rpc = (method, params) => backend.invoke('daemon_rpc', { method, params });
      await expect(rpc('vault_gap_count', { accountId: 'nobody' })).rejects.toThrow(/^E_ACCOUNT_NOT_FOUND: nobody$/);
      await expect(rpc('vault_gap_save', { accountId: 'nobody', accountJson: '{}' })).rejects.toThrow(/^E_ACCOUNT_NOT_FOUND: nobody$/);
    });
  });

  it('imports into a new folder kept on this computer, lists it and deletes it, as the daemon does', async () => {
    const backend = createDemoBackend();
    const account = backend.accounts[0];
    const rpc = (method, params) => backend.invoke('daemon_rpc', { method, params });
    await expect(rpc('list_local_folders', { accountId: account.id })).resolves.toEqual([]);

    const result = await rpc('import_mbox', { sourcePath: 'browser-sample/mailvault-demo.mbox', accountId: account.id, mode: 'folder' });
    const name = result.folder?.name;
    expect(name).toMatch(/^MBOX import \d{4}-\d{2}-\d{2}$/);
    expect(result).toMatchObject({ emailCount: 1, skippedCount: 0, accountId: account.id, mailbox: name, folder: { name, dir: name.replace(/ /g, '_') } });
    // A second import the same day gets the next name, as the daemon's does.
    const again = await rpc('import_mbox', { sourcePath: 'browser-sample/mailvault-demo.mbox', accountId: account.id, mode: 'folder' });
    expect(again.folder.name).toBe(`${name} 2`);

    const listed = await rpc('list_local_folders', { accountId: account.id });
    expect(listed.map(f => f.name)).toEqual([name, `${name} 2`]);
    expect(listed[0]).toMatchObject({ dir: name.replace(/ /g, '_'), kind: 'import' });
    // Its mail is in the vault only, and the server folder list never names it.
    const vault = await rpc('vault_uid_sets', { accountId: account.id, mailbox: name });
    expect(vault.archived).toHaveLength(1);
    const { mailboxes } = await backend.invoke('imap_get_mailboxes', { accountId: account.id });
    expect(mailboxes.some(m => m.path === name)).toBe(false);
    // Another account has none.
    await expect(rpc('list_local_folders', { accountId: backend.accounts[1].id })).resolves.toEqual([]);

    await expect(rpc('delete_local_folder', { accountId: account.id, name: 'INBOX' })).rejects.toThrow(/^E_NOT_LOCAL_FOLDER: /);
    await expect(rpc('delete_local_folder', { accountId: account.id, name })).resolves.toMatchObject({ deleted: 1 });
    expect((await rpc('list_local_folders', { accountId: account.id })).map(f => f.name)).toEqual([`${name} 2`]);
    expect((await rpc('vault_uid_sets', { accountId: account.id, mailbox: name })).saved).toEqual([]);
    // Survives a saved and restored demo session.
    const restored = createDemoBackend();
    restored.restoreState(backend.exportState());
    expect((await restored.invoke('daemon_rpc', { method: 'list_local_folders', params: { accountId: account.id } })).map(f => f.name)).toEqual([`${name} 2`]);
  });

  it('stands in for the daemon Insights model: a build frame, then charts and a drill-down', async () => {
    const backend = createDemoBackend();
    const [account] = backend.snapshot().accounts;
    const frames = [];
    const stop = backend.on('insights-build-progress', ({ payload }) => frames.push(payload));
    const rpc = (method, params) => backend.invoke('daemon_rpc', { method, params });
    expect(await rpc('insights.build', { buildId: 'demo-1', accountIds: [account.id] })).toEqual({ ok: true, buildId: 'demo-1' });
    await new Promise(resolve => setTimeout(resolve, 0));
    stop();
    expect(frames.at(-1)).toMatchObject({ buildId: 'demo-1', finished: true, ok: true });
    const query = { accountIds: [account.id], startDate: '2000-01-01', endDate: '2030-12-31', timeZone: 'UTC', direction: 'both', senderAddress: null, timelineBucket: 'week', senderSort: 'count' };
    const { result } = await rpc('insights.aggregate', { buildId: 'demo-1', query });
    expect(result.totals.both).toBeGreaterThan(0);
    expect(result.senders.length).toBeGreaterThan(0);
    const top = result.senders[0];
    const { messages } = await rpc('insights.messages', { buildId: 'demo-1', query, selection: { senderAddress: top.address } });
    expect(messages).toHaveLength(top.count);
    expect(messages[0].copies[0]).toMatchObject({ accountId: account.id });
    await rpc('insights.release', { buildId: 'demo-1' });
    expect(await rpc('insights.aggregate', { buildId: 'demo-1', query })).toMatchObject({ ok: false, error: { code: 'modelExpired' } });
  });

  it('serves daemon-owned search index commands through daemon_rpc', async () => {
    const backend = createDemoBackend();
    const status = await backend.invoke('daemon_rpc', { method: 'search_index_status', params: {} });
    expect(status).toMatchObject({ available: false, state: 'unavailable', firstPassDone: false });
    await expect(backend.invoke('daemon_rpc', { method: 'search_index_destroy', params: {} })).resolves.toEqual({ ok: true });
    await expect(backend.invoke('daemon_rpc', { method: 'vault_search', params: { request: { accountId: 'x', query: 'y' } } })).resolves.toEqual({ available: false });
  });

  it('answers alias discovery in the daemon shape without asking any provider', async () => {
    const backend = createDemoBackend();
    const [studio, personal] = backend.snapshot().accounts || [];
    const found = await backend.invoke('daemon_rpc', { method: 'aliases.discover', params: { account: studio, accountId: studio?.id } });
    expect(found.provider).toEqual({ status: 'unsupported', aliases: [] });
    expect(found.detected.length).toBeGreaterThan(0);
    for (const entry of found.detected) {
      expect(entry).toEqual({ address: expect.stringContaining('@'), name: expect.any(String), count: expect.any(Number), source: expect.stringMatching(/^(sent_from|delivered_to)$/) });
    }
    const none = await backend.invoke('daemon_rpc', { method: 'aliases.discover', params: { account: personal, accountId: personal?.id } });
    expect(none).toEqual({ provider: { status: 'unsupported', aliases: [] }, detected: [] });
  });

  it('keeps each account\'s alias list in the settings document, the way the daemon does', async () => {
    const backend = createDemoBackend({ initialSettings: { 'mailvault-settings': { state: {}, version: 5 } } });
    const [studio] = backend.snapshot().accounts || [];
    const ask = (method, params) => backend.invoke('daemon_rpc', { method, params: { accountId: studio.id, loginEmail: studio.email, ...params } });

    await expect(ask('aliases.add', { address: studio.email })).resolves.toEqual({ ok: false, reason: 'login' });
    const added = await ask('aliases.add', { address: ' desk@primecut.studio ', name: 'Desk' });
    expect(added).toMatchObject({ ok: true, alias: { address: 'desk@primecut.studio', name: 'Desk', source: 'manual' } });
    await expect(ask('aliases.add', { address: 'DESK@primecut.studio' })).resolves.toEqual({ ok: false, reason: 'duplicate' });

    const found = await ask('aliases.refresh', {});
    expect(found.providerStatus).toBe('unsupported');
    expect(found.added.map(a => a.address)).toEqual(['hello@primecut.studio']);
    expect(found.suggestions.map(a => a.address)).toEqual(['bookings@primecut.studio']);

    await ask('aliases.remove', { address: 'hello@primecut.studio' });
    const listed = await ask('aliases.list', {});
    expect(listed.aliases.map(a => a.address)).toEqual(['desk@primecut.studio']);
    expect(listed.dismissed).toEqual(['hello@primecut.studio']);
    await expect(ask('aliases.refresh', { auto: true })).resolves.toEqual({ scheduled: false });
  });

  it('keeps native-shaped sync, folder, backup and browser file contracts usable', async () => {
    const backend = createDemoBackend();
    const account = backend.accounts[0];
    const started = await backend.invoke('daemon_rpc', { method: 'sync.now', params: { account, mailbox: 'Sent' } });
    expect(started).toMatchObject({ started: true, account_id: account.id, mailbox: 'Sent' });
    expect(Number.isFinite(started.ticket)).toBe(true);
    await expect(backend.invoke('daemon_rpc', { method: 'sync.wait', params: { ticket: started.ticket } }))
      .resolves.toMatchObject({ account_id: account.id, mailbox: 'Sent', success: true, total_emails: expect.any(Number) });

    const mailboxes = (await backend.invoke('imap_get_mailboxes', { account })).mailboxes;
    expect(mailboxes.map(folder => folder.path)).toEqual(expect.arrayContaining(['Clients', 'Clients/Skewer', 'Clients/Tenderloin']));
    const backup = await backend.invoke('backup_status', { accountId: account.id });
    expect(backup.total_app).toBeLessThanOrEqual(backup.total_server);
    expect(Buffer.from(backend.snapshot().messages.find(row => row.uid === 201).attachments[0].contentBase64, 'base64').toString('ascii')).toContain('%PDF-1.4');
  });
});

it('preserves native-shaped backup config and completion under a neutral settings delta', async () => {
  const name='mailvault-settings';
  const baseline={version:3,state:{language:'en',obsolete:'remove',backupGlobalEnabled:false,backupSchedules:{legacy:{enabled:true,interval:'daily'}},backupState:{},backupHistory:{}}};
  const backend=createDemoBackend({initialSettings:{[name]:baseline}});
  const call=(method,params={})=>backend.invoke('daemon_rpc',{method,params});
  const configured=await call('backup.schedule.set',{baseVersion:0,patch:{backupGlobalEnabled:true,backupSchedules:{legacy:null}}});
  expect(configured.config.backupGlobalEnabled).toBe(true);
  const accountId=backend.accounts[0].id;
  const accepted=await call('backup.run_now',{accountId,requestId:'demo-native-manual'});
  expect((await call('backup.schedule.get')).requests['demo-native-manual'].status).toBe('success');
  const neutral=structuredClone(baseline);neutral.state.language='de';delete neutral.state.obsolete;neutral.state.literalNull=null;
  const written=await call('settings.replace',{values:{[name]:neutral},bases:{[name]:baseline}});
  const current=(await call('settings.get')).values[name].state;
  expect(current.backupGlobalEnabled).toBe(true);
  expect(current.backupSchedules).toEqual({});
  expect(current.backupHistory[accountId]).toHaveLength(1);
  expect(current.backupState[accountId].lastStatus).toBe('success');
  expect(current.language).toBe('de');expect(current.obsolete).toBeUndefined();expect(current.literalNull).toBeNull();
  expect(written.values[name].state).toEqual(current);
  expect((await call('backup.run_now',{accountId,requestId:'demo-native-manual'})).runId).toBe(accepted.runId);
  expect((await call('settings.get')).values[name].state.backupHistory[accountId]).toHaveLength(1);
});
