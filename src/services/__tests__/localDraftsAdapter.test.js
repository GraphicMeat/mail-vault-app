import { beforeEach, describe, expect, it, vi } from 'vitest';
// db/keychain checks transport on import; its reply must still be a Promise.
const send = vi.hoisted(() => vi.fn().mockResolvedValue('/tmp/mailvault-test'));
vi.mock('../transport', () => ({ send }));
vi.mock('../transport.js', () => ({ send }));
const store = vi.hoisted(() => ({ state: {} }));
vi.mock('../../stores/mailStore', () => ({ useMailStore: {
  getState: () => store.state,
  setState: update => { store.state = { ...store.state, ...(typeof update === 'function' ? update(store.state) : update) }; },
} }));
vi.mock('../api', () => ({ buildDraftMime: async () => ({ rawBase64: 'b2xk' }), appendLocalIndex: async () => {}, removeFromLocalIndex: async () => {} }));
vi.mock('../db', () => ({ getLocalIndexEntry: vi.fn(), getCachedMailboxes: vi.fn() }));
import * as drafts from '../localDrafts';
import { forgetPictures, pictureName, shortenPictures } from '../../utils/heavyData';
const payload = { to: '', cc: '', bcc: '', subject: '', html: '', text: '', inReplyTo: '', references: '', attachments: [] };
const identity = (uid, accountId = 'a') => ({ accountId, mailbox: 'Drafts', uid, messageId: '<native>', sha256: 'native-only' });
const reply = (revision = 1, uid = 2) => ({ draftId: 'd', revision, disposition: 'saved', current: { identity: identity(uid), entry: { uid, subject: 'current', source: 'local_draft' } }, pending: null, cleanupIdentities: [], discarded: false, cleanup: 'complete', accountId: 'a', mailbox: 'Drafts', uid, entry: { uid, source: 'local_draft' } });
beforeEach(async () => {
  globalThis.window = { __TAURI__: { core: { invoke: vi.fn() } }, addEventListener() {}, removeEventListener() {} };
  send.mockReset().mockResolvedValue('/tmp/mailvault-test');
  const projection = await import('../draftProjection'); projection.resetDraftProjectionForTest();
  drafts.setComposeOpener(null);
  store.state = { activeAccountId: 'a', activeMailbox: 'Drafts', localEmails: [], emails: [], savedEmailIds: new Set(), archivedEmailIds: new Set(), updateSortedEmails: vi.fn() };
});
it('serializes only the complete native request and maps source without attachment IO', async () => {
  send.mockResolvedValue(reply());
  const source = { accountId: 'a', mailbox: 'INBOX', uid: 9, attachmentIndex: 0 };
  await drafts.saveLocalDraft({ draftId: 'd', revision: 1, accountId: 'a', account: { password: 'never' }, mailbox: 'wrong', uid: 99, fromAddress: 'me@example.test', displayName: 'Me', payload: { ...payload, attachments: [{ filename: 'empty', contentType: 'text/plain', content: '', size: 123, isFromOriginal: true, _source: source }] }, snippet: '' });
  expect(send.mock.calls).toEqual([['drafts.save', { draftId: 'd', revision: 1, accountId: 'a', fromAddress: 'me@example.test', displayName: 'Me', snapshot: { ...payload, attachments: [{ filename: 'empty', contentType: 'text/plain', content: '', source }] }, snippet: '' }]]);
});
it('refuses component calls without stable identity or complete content before writes', async () => {
  await expect(drafts.saveLocalDraft({ accountId: 'a', payload })).rejects.toThrow();
  await expect(drafts.saveLocalDraft({ draftId: 'd', revision: 1, accountId: 'a', payload: { html: 'partial' } })).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});
it.each([
  ['null', null], ['undefined', undefined], ['a number', 7],
])('saves a header field holding %s as text instead of refusing the draft', async (_, value) => {
  send.mockResolvedValue(reply());
  await drafts.saveLocalDraft({ draftId: 'd', revision: 1, accountId: 'a', payload: { ...payload, inReplyTo: value, references: value, cc: value } });
  const { snapshot } = send.mock.calls[0][1];
  for (const field of ['inReplyTo', 'references', 'cc']) expect(snapshot[field]).toBe(value == null ? '' : String(value));
});
it('saves array references as one header value', async () => {
  send.mockResolvedValue(reply());
  await drafts.saveLocalDraft({ draftId: 'd', revision: 1, accountId: 'a', payload: { ...payload, references: ['<a@b>', '<c@d>'] } });
  expect(send.mock.calls[0][1].snapshot.references).toBe('<a@b> <c@d>');
});
it('replaces lone surrogates, which the daemon JSON parser refuses, everywhere they can be typed', async () => {
  send.mockResolvedValue(reply());
  const broken = 'half \uD83D emoji \uDC4D 👍';
  const fixed = 'half \uFFFD emoji \uFFFD 👍';
  await drafts.saveLocalDraft({ draftId: 'd', revision: 1, accountId: 'a', fromAddress: broken, displayName: broken, snippet: broken,
    payload: { ...payload, to: broken, subject: broken, html: broken, text: broken, attachments: [{ filename: broken, contentType: 'a/b', content: 'QUJD' }] } });
  const sent = send.mock.calls[0][1];
  expect([sent.fromAddress, sent.displayName, sent.snippet, sent.snapshot.to, sent.snapshot.subject, sent.snapshot.html, sent.snapshot.text, sent.snapshot.attachments[0].filename]).toEqual(Array(8).fill(fixed));
  expect(() => JSON.parse(JSON.stringify(sent))).not.toThrow();
});
it('passes attachments with no name or type through for the daemon to name', async () => {
  send.mockResolvedValue(reply());
  await drafts.saveLocalDraft({ draftId: 'd', revision: 1, accountId: 'a', payload: { ...payload, attachments: [{ content: 'QUJD' }, { filename: null, contentType: null, content: 'QUJD' }] } });
  expect(send.mock.calls[0][1].snapshot.attachments).toEqual([{ filename: '', contentType: '', content: 'QUJD' }, { filename: '', contentType: '', content: 'QUJD' }]);
});
it('returns superseded honestly and cannot replace a newer accepted projection', async () => {
  send.mockResolvedValueOnce(reply(3, 30)).mockResolvedValueOnce({ ...reply(2, 20), disposition: 'superseded' });
  const req = { draftId: 'd', revision: 3, accountId: 'a', fromAddress: '', displayName: '', payload, snippet: '' };
  await drafts.saveLocalDraft(req);
  expect((await drafts.saveLocalDraft({ ...req, revision: 2 })).disposition).toBe('superseded');
  expect(store.state.localEmails.map(r => r.uid)).toEqual([30]);
});
it('reopens a cleaned historical row by stable ID without old tuple authority', async () => {
  const open = vi.fn(); drafts.setComposeOpener(open);
  send.mockResolvedValue({ drafts: [{ ...reply(4, 40), eml: { html: '<p>latest</p>', attachments: [] } }], managed: [reply(4, 40)] });
  expect(await drafts.openLocalDraft('a', 'Drafts', 10, 'd')).toBe(true);
  expect(send).toHaveBeenCalledExactlyOnceWith('drafts.list', { draftId: 'd', includeContent: true });
  expect(open.mock.calls[0][0]).toMatchObject({ _draftId: 'd', _draftRevision: 4, _draftAcceptedRevision: 4, _draftUid: 40, body: '<p>latest</p>' });
});
it.each([{ terminal: true }, { pending: true }, { missingBody: true }])('consumes managed unavailable outcome %j without opening or viewer fallback', async flags => {
  const open = vi.fn(); drafts.setComposeOpener(open);
  send.mockResolvedValue({ drafts: [], managed: [reply()], ...flags });
  expect(await drafts.openLocalDraft('a', 'Drafts', 10, 'd')).toBe(true);
  expect(open).not.toHaveBeenCalled();
});
it('adopts a legacy identity before canonical discard and retains cleanup pending', async () => {
  send.mockResolvedValueOnce({ drafts: [{ ...reply(), eml: { html: '', attachments: [] } }], managed: [reply()] }).mockResolvedValueOnce({ draftId: 'd', discarded: true, cleanup: 'pending', cleanupIdentities: [identity(2)] });
  const result = await drafts.deleteLocalDraft({ accountId: 'a', mailbox: 'Drafts', uid: 2 });
  expect(send.mock.calls).toEqual([['drafts.list', { identity: { accountId: 'a', mailbox: 'Drafts', uid: 2 }, includeContent: true }], ['drafts.discard', { draftId: 'd' }]]);
  expect(result.cleanup).toBe('pending');
});
it('reconciles an unknown save by stable ID before retrying the same revision', async () => {
  send.mockRejectedValueOnce(new Error('lost acknowledgment')).mockResolvedValueOnce({ drafts: [reply()], managed: [reply()] }).mockResolvedValueOnce({ ...reply(), disposition: 'unchanged' });
  const request = { draftId: 'd', revision: 1, accountId: 'a', fromAddress: '', displayName: '', payload, snippet: '' };
  await expect(drafts.saveLocalDraft(request)).rejects.toThrow('lost acknowledgment');
  expect(store.state.localEmails.map(r => r.uid)).toEqual([2]);
  await drafts.saveLocalDraft(request);
  expect(send.mock.calls.map(([name]) => name)).toEqual(['drafts.save', 'drafts.list', 'drafts.save']);
  expect(send.mock.calls[1][1]).toEqual({ draftId: 'd' });
  expect(send.mock.calls[0][1]).toEqual(send.mock.calls[2][1]);
});
it('does not regress completed cleanup when an older same-revision save reply arrives', async () => {
  let resolve;
  send.mockImplementation(method => method === 'drafts.save' ? new Promise(r => { resolve = r; }) : Promise.resolve({ drafts: [reply(2, 20)], managed: [reply(2, 20)] }));
  const saving = drafts.saveLocalDraft({ draftId: 'd', revision: 2, accountId: 'a', fromAddress: '', displayName: '', payload, snippet: '' });
  await drafts.reconcileLocalDraft('d');
  resolve({ ...reply(2, 20), cleanup: 'pending', cleanupIdentities: [identity(10)] });
  await saving;
  expect((await import('../draftProjection')).getDraftProjection().managed[0].cleanup).toBe('complete');
});
it('retries metadata after a synchronous transport failure instead of caching unavailable forever', async () => {
  const projection = await import('../draftProjection');
  send.mockImplementationOnce(() => { throw new Error('disconnected'); }).mockResolvedValueOnce({ drafts: [], managed: [] });
  expect((await projection.refreshDraftProjection()).available).toBe(false);
  expect((await projection.refreshDraftProjection()).available).toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
});
it('does not restore pending cleanup from a delayed discard after another discard completes', async () => {
  const projection = await import('../draftProjection'); projection.observeDraftOutcome(reply());
  let resolve;
  send.mockImplementationOnce(() => new Promise(r => { resolve = r; })).mockResolvedValueOnce({ draftId: 'd', discarded: true, cleanup: 'complete', cleanupIdentities: [] });
  const old = drafts.deleteLocalDraft({ draftId: 'd' });
  await drafts.deleteLocalDraft({ draftId: 'd' });
  resolve({ draftId: 'd', discarded: true, cleanup: 'pending', cleanupIdentities: [identity(2)] }); await old;
  expect(projection.getDraftProjection().managed[0]).toMatchObject({ discarded: true, cleanup: 'complete', cleanupIdentities: [] });
  expect(store.state.localEmails).toEqual([]);
  expect([...store.state.archivedEmailIds]).toEqual([]);
});
it.each(['metadata', 'content'])('does not restore pending cleanup from an older terminal %s read after discard completes', async kind => {
  const projection = await import('../draftProjection'); projection.observeDraftOutcome(reply(2));
  let resolve;
  send.mockImplementationOnce(() => new Promise(r => { resolve = r; })).mockResolvedValueOnce({ draftId: 'd', discarded: true, cleanup: 'complete', cleanupIdentities: [] });
  drafts.setComposeOpener(vi.fn());
  const old = kind === 'metadata' ? drafts.reconcileLocalDraft('d') : drafts.openLocalDraft('a', 'Drafts', 2, 'd');
  await drafts.deleteLocalDraft({ draftId: 'd' });
  resolve({ drafts: [], managed: [{ ...reply(2), current: null, discarded: true, cleanup: 'pending', cleanupIdentities: [identity(2)] }], terminal: true }); await old;
  expect(projection.getDraftProjection().managed[0]).toMatchObject({ discarded: true, cleanup: 'complete', cleanupIdentities: [] });
  expect(store.state.localEmails).toEqual([]);
});
it('retains first terminal acceptance even when a newer save observation arrived while discard waited', async () => {
  const projection = await import('../draftProjection'); projection.observeDraftOutcome(reply());
  let resolve;
  send.mockImplementationOnce(() => new Promise(r => { resolve = r; })).mockResolvedValueOnce(reply(3, 30));
  const discarding = drafts.deleteLocalDraft({ draftId: 'd' });
  await drafts.saveLocalDraft({ draftId: 'd', revision: 3, accountId: 'a', fromAddress: '', displayName: '', payload, snippet: '' });
  resolve({ draftId: 'd', discarded: true, cleanup: 'pending', cleanupIdentities: [identity(30)] }); await discarding;
  expect(projection.getDraftProjection().managed[0]).toMatchObject({ discarded: true, cleanup: 'pending' });
  expect(store.state.localEmails).toEqual([expect.objectContaining({ _draftUnavailable: true, _draftState: 'cleanupPending' })]);
});
it('allows terminal cleanup to progress from pending to complete for discards started together', async () => {
  const projection = await import('../draftProjection'); projection.observeDraftOutcome(reply());
  let resolveFirst, resolveSecond;
  send.mockImplementationOnce(() => new Promise(r => { resolveFirst = r; })).mockImplementationOnce(() => new Promise(r => { resolveSecond = r; }));
  const first = drafts.deleteLocalDraft({ draftId: 'd' });
  const second = drafts.deleteLocalDraft({ draftId: 'd' });
  resolveFirst({ draftId: 'd', discarded: true, cleanup: 'pending', cleanupIdentities: [identity(2)] }); await first;
  resolveSecond({ draftId: 'd', discarded: true, cleanup: 'complete', cleanupIdentities: [] }); await second;
  expect(projection.getDraftProjection().managed[0]).toMatchObject({ discarded: true, cleanup: 'complete', cleanupIdentities: [] });
  expect(store.state.localEmails).toEqual([]);
});
it('does not open a late nonterminal content reply after the same draft became terminal', async () => {
  const projection = await import('../draftProjection'); projection.observeDraftOutcome(reply());
  const open = vi.fn(); drafts.setComposeOpener(open);
  let resolve;
  send.mockImplementationOnce(() => new Promise(r => { resolve = r; })).mockResolvedValueOnce({ draftId: 'd', discarded: true, cleanup: 'complete', cleanupIdentities: [] });
  const opening = drafts.openLocalDraft('a', 'Drafts', 2, 'd');
  await drafts.deleteLocalDraft({ draftId: 'd' });
  resolve({ drafts: [{ ...reply(), eml: { html: '<p>accepted before discard</p>', attachments: [] } }], managed: [reply()] });
  expect(await opening).toBe(true);
  expect(open).not.toHaveBeenCalled();
  expect(projection.getDraftProjection().managed[0]).toMatchObject({ discarded: true, cleanup: 'complete' });
});


it('does not publish a delayed child reconciliation after its owner fence changes', async () => {
  let finish; let current = true;
  send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const read = drafts.reconcileLocalDraft('d', { isCurrent: () => current });
  current = false; finish({ drafts: [reply(4, 40)], managed: [reply(4, 40)] });
  await read;
  expect(store.state.localEmails).toEqual([]);
  expect((await import('../draftProjection')).getDraftProjection().managed).toEqual([]);
});


it('conditionally retires only the original issued bound and publishes a validated native skip', async () => {
  const skipped = { ...reply(5, 50), discarded: false, skipped: true, reason: 'newer_revision', newerRevision: 5, throughRevision: 3 };
  send.mockResolvedValue(skipped);
  await expect(drafts.cleanupDraftFor({ _draftId: 'd', _draftRevision: 5, _draftCleanupThroughRevision: 3 })).resolves.toEqual(skipped);
  expect(send.mock.calls).toEqual([['drafts.discard', { draftId: 'd', throughRevision: 3 }]]);
  expect(store.state.localEmails.map(row => row.uid)).toEqual([50]);
});
it('never degrades an unbound or malformed conditional cleanup to unconditional discard', async () => {
  expect(await drafts.cleanupDraftFor({ _draftId: 'd' })).toMatchObject({ discarded: false, skipped: true, reason: 'unbound_revision' });
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce({ draftId: 'd', discarded: true, cleanup: 'complete' });
  await expect(drafts.cleanupDraftFor({ _draftId: 'd', _draftRevision: 3 })).rejects.toThrow();
  expect(send.mock.calls).toEqual([['drafts.discard', { draftId: 'd', throughRevision: 3 }]]);
  send.mockResolvedValueOnce({ ...reply(2), skipped: true, reason: 'newer_revision', newerRevision: 2, throughRevision: 3 });
  await expect(drafts.cleanupDraftFor({ _draftId: 'd', _draftRevision: 3 })).rejects.toThrow();
});

describe('attachment bytes already saved', () => {
  const photo = 'A'.repeat(100 * 1024);
  const request = (revision, text, attachments = [{ filename: 'p.png', contentType: 'image/png', content: photo }]) => ({
    draftId: 'big', revision, accountId: 'a', fromAddress: '', displayName: '', snippet: '', payload: { ...payload, text, attachments } });
  const answer = revision => ({ ...reply(revision), draftId: 'big' });
  const files = call => send.mock.calls[call][1].snapshot.attachments;

  it('are named, not sent, on the next save', async () => {
    send.mockResolvedValueOnce(answer(1)).mockResolvedValueOnce(answer(2)).mockResolvedValueOnce(answer(3));
    await drafts.saveLocalDraft(request(1, 'a')); await drafts.saveLocalDraft(request(2, 'ab')); await drafts.saveLocalDraft(request(3, 'abc'));
    expect(files(0)[0].content).toBe(photo);
    expect(files(1)).toEqual([{ filename: 'p.png', contentType: 'image/png', kept: { revision: 1, index: 0, length: photo.length } }]);
    expect(files(2)[0].kept.revision).toBe(2);
  });
  it('are let go a few minutes after the last save, so a closed draft does not hold its files in memory', async () => {
    vi.useFakeTimers();
    try {
      send.mockResolvedValueOnce(answer(1)).mockResolvedValueOnce(answer(2)).mockResolvedValueOnce(answer(3));
      await drafts.saveLocalDraft(request(1, 'a'));
      vi.advanceTimersByTime(4 * 60_000);
      await drafts.saveLocalDraft(request(2, 'ab'));
      expect(files(1)[0].kept).toBeTruthy();
      vi.advanceTimersByTime(5 * 60_000);
      await drafts.saveLocalDraft(request(3, 'abc'));
      expect(files(2)[0].content).toBe(photo);
    } finally { vi.useRealTimers(); }
  });
  it('go whole in the same save when the daemon refuses the name, and after any failed save', async () => {
    send.mockResolvedValueOnce(answer(1)).mockRejectedValueOnce(new Error('unknown field `kept`')).mockResolvedValueOnce(answer(2));
    await drafts.saveLocalDraft(request(1, 'a'));
    expect((await drafts.saveLocalDraft(request(2, 'ab'))).revision).toBe(2);
    expect(files(1)[0].kept).toBeTruthy(); expect(files(2)[0].content).toBe(photo);
    send.mockReset().mockRejectedValue(new Error('down'));
    await expect(drafts.saveLocalDraft(request(3, 'abc'))).rejects.toThrow('down');
    send.mockReset().mockResolvedValue(answer(3));
    await drafts.saveLocalDraft(request(3, 'abc'));
    expect(files(0)[0].content).toBe(photo);
  });
  it('are not named after a save that left a file out', async () => {
    send.mockResolvedValueOnce({ ...answer(1), omittedAttachments: ['p.png'] }).mockResolvedValueOnce(answer(2));
    await drafts.saveLocalDraft(request(1, 'a')); await drafts.saveLocalDraft(request(2, 'ab'));
    expect(files(1)[0].content).toBe(photo);
  });
});

describe('big pictures in the text', () => {
  const uri = letter => `data:image/png;base64,${letter.repeat(100 * 1024)}`;
  const text = (...letters) => letters.map(letter => `<img src="${uri(letter)}">`).join('');
  const request = (revision, html) => ({ draftId: 'shown', revision, accountId: 'a', fromAddress: '', displayName: '', snippet: '',
    payload: { ...payload, html: shortenPictures(html), attachments: [] } });
  const answer = revision => ({ ...reply(revision), draftId: 'shown' });
  const sent = call => send.mock.calls[call][1].snapshot;

  it('go whole once, then by name, with a new one whole beside them', async () => {
    send.mockResolvedValueOnce(answer(1)).mockResolvedValueOnce(answer(2));
    await drafts.saveLocalDraft(request(1, text('A'))); await drafts.saveLocalDraft(request(2, text('A', 'B')));
    expect(sent(0).html).toBe(text('A')); expect(sent(0).keptPictures).toBeUndefined();
    expect(sent(1)).toMatchObject({ keptPictures: [pictureName(uri('A'))], html: `<img src="${pictureName(uri('A'))}">${text('B')}` });
  });
  it('go whole in the same save when the daemon refuses the name', async () => {
    send.mockResolvedValueOnce(answer(1)).mockRejectedValueOnce(new Error('changed')).mockResolvedValueOnce(answer(2));
    await drafts.saveLocalDraft(request(1, text('A'))); await drafts.saveLocalDraft(request(2, text('A')));
    expect(sent(2).html).toBe(text('A'));
  });
  it('never save as a name alone', async () => {
    const lost = request(1, text('A')); forgetPictures();
    await expect(drafts.saveLocalDraft({ ...lost, draftId: 'gone' })).rejects.toThrow();
    expect(send.mock.calls.filter(([method]) => method === 'drafts.save')).toEqual([]);
  });
});
