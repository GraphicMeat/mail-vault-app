// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const { io } = vi.hoisted(() => ({ io: { context: null, ackGate: null, rpcGate: null, ackCalls: 0, calls: [], failure: null } }));
vi.mock('../../stores/safeStorage', async original => ({ ...(await original()), flushSafeStorage: async () => {
  io.ackCalls++; if (io.ackGate) await io.ackGate; return io.context.version;
} }));
vi.mock('../transport', () => ({ send: async (_method, params) => {
  io.calls.push(params); if (io.rpcGate) await io.rpcGate;
  if (io.failure) throw io.failure;
  const { prepareDemoCompose } = await import('../../demo/composePrep');
  return prepareDemoCompose(params, { accounts: io.context.mail.accounts, values: { 'mailvault-settings': { state: io.context.settings } }, version: io.context.version });
} }));
vi.mock('../../utils/dateFormat', () => ({ formatDateTime: value => `date:${value}` }));
const { phoneRpc } = vi.hoisted(() => ({ phoneRpc: vi.fn() }));
vi.mock('../../mobile/transport', () => ({ daemonCall: phoneRpc, pickFiles: vi.fn(), openFile: vi.fn(), shareFile: vi.fn(), listen: vi.fn() }));
import { createReplyFillController } from '../replyFill';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const one = { id: 'one', email: 'me@example.test' };
const two = { id: 'two', email: 'second@example.test' };
const header = { uid: 7, _accountId: 'one', _mailbox: 'INBOX', subject: 'Original', from: { address: 'writer@example.test' }, to: [{ address: one.email }, { address: 'own-alias@example.test' }], text: '' };
const make = (minimized = true, large = false) => {
  const issued = { revision: 9, accountId: 'one', payload: { html: '<p>immutable issued bytes</p>' } };
  const data = { to: 'original@example.test', cc: '', bcc: 'authored-bcc@example.test', subject: 'Before', body: '<p>Before edit</p>', _accountId: 'one', _fromAddress: one.email,
    _draftId: 'stable', _draftRevision: 9, _draftContent: issued, _baseline: { body: '<p>baseline</p>' } };
  let windows = [{ id: 7, mode: 'reply', replyTo: header, minimized, snapshot: data, initialData: data }];
  const full = { ...header, html: large ? '<p>' + '界'.repeat(750000) + 'FINAL_ORIGINAL</p>' : '<p>full body</p>',
    _threadContext: Array.from({ length: large ? 70 : 2 }, (_, i) => ({ ...header, date: `stamp-${i}`, html: `<p>START-${i}:` + (large ? 'x'.repeat(35000) : '') + `:END-${i}</p>` })) };
  const onError = vi.fn();
  const controller = createReplyFillController({ getWindows: () => windows, commitWindows: async apply => { windows = apply(windows); return windows; }, getContext: () => io.context, onError });
  return { controller, onError, full, issued, data, get windows() { return windows; }, set windows(value) { windows = value; },
    fill: () => controller.fill({ mode: 'reply', _fillFrom: header, replyTo: full }) };
};
beforeEach(() => {
  io.context = { version: 1, mail: { accounts: [one, two], activeAccountId: 'one', lastSelectedAccountId: 'one' }, settings: { aliases: {}, sendAsAddresses: {}, getOrderedAccounts: accounts => accounts } };
  io.ackGate = null; io.rpcGate = null; io.ackCalls = 0; io.calls = []; io.failure = null;
});
describe('App-owned asynchronous reply fills', () => {
  it.each([['ACK', true], ['RPC', true], ['ACK', false], ['RPC', false]])('retains the complete large intent after identity changes during %s (minimized=%s)', async (phase, minimized) => {
    const gate = deferred(); if (phase === 'ACK') io.ackGate = gate.promise; else io.rpcGate = gate.promise;
    const h = make(minimized, true); const filling = h.fill();
    await vi.waitFor(() => expect(phase === 'ACK' ? io.ackCalls : io.calls.length).toBe(1));
    const latest = { ...h.data, to: 'latest@example.test', subject: 'Latest subject', body: '<p>Latest template edit</p>', _accountId: 'two', _fromAddress: 'picked@example.test' };
    h.windows = h.windows.map(w => ({ ...w, snapshot: latest, initialData: latest }));
    io.context.settings.aliases = { two: [{ address: 'own-alias@example.test' }, { address: 'picked@example.test' }] };
    io.context.settings.sendAsAddresses = { two: 'default@example.test' }; io.context.version = 2;
    gate.resolve(); await filling;
    const window = h.windows[0];
    expect(window.replyTo === h.full).toBe(true);
    const prepared = minimized ? window.snapshot : window.preparedQuote.result;
    expect((minimized ? prepared._quotedHtml : prepared.quotedHtml).endsWith(h.full.html)).toBe(true);
    expect(minimized ? prepared._contextHtml : prepared.contextHtml).toContain(':END-69</p>');
    expect(window.snapshot).toMatchObject({ to: latest.to, bcc: latest.bcc, subject: latest.subject, body: latest.body, _accountId: 'two', _fromAddress: 'picked@example.test', _draftRevision: 9 });
    expect(window.snapshot._draftContent).toBe(h.issued); expect(window.snapshot._baseline).toBe(latest._baseline);
    expect(io.calls.at(-1).accountId).toBe('two'); expect(io.calls.at(-1).pickedFrom).toBe('picked@example.test');
    expect(io.calls.at(-1).threadContext).toHaveLength(70); expect(io.calls.at(-1).original.html).toBe(h.full.html);
    expect(h.onError).not.toHaveBeenCalled(); expect(io.ackCalls).toBe(2); expect(io.calls.length).toBe(phase === 'ACK' ? 1 : 2);
  });
  it.each(['ACK', 'RPC'].flatMap(phase => ['closed', 'terminal', 'detached', 'replaced'].map(state => [phase, state])))('refuses a %s completion for a %s window', async (phase, state) => {
    const gate = deferred(); if (phase === 'ACK') io.ackGate = gate.promise; else io.rpcGate = gate.promise;
    const h = make(); const filling = h.fill();
    await vi.waitFor(() => expect(phase === 'ACK' ? io.ackCalls : io.calls.length).toBe(1));
    h.windows = state === 'closed' ? [] : h.windows.map(w => state === 'terminal' ? { ...w, snapshot: { ...w.snapshot, _draftTerminal: 'sent' } }
      : state === 'detached' ? { ...w, detached: true } : { ...w, id: 99 });
    const refused = h.windows; gate.resolve(); await filling;
    expect(h.windows).toBe(refused); expect(h.onError).not.toHaveBeenCalled(); expect(io.ackCalls).toBe(1);
  });
  it('reports an ordinary timeout once without an automatic retry loop', async () => {
    io.failure = new Error('compose.preparationUnavailable');
    const h = make(); await h.fill();
    expect(io.ackCalls).toBe(1); expect(io.calls).toHaveLength(1); expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.windows[0].replyTo).toBe(header); expect(h.windows[0].snapshot._draftContent).toBe(h.issued);
  });
  it('coalesces a newer resolved body while the first native request is pending', async () => {
    const gate = deferred(); io.rpcGate = gate.promise;
    const h = make(); const filling = h.fill(); await vi.waitFor(() => expect(io.calls).toHaveLength(1));
    const newest = { ...h.full, html: '<p>newest resolved body</p>' };
    const second = h.controller.fill({ mode: 'reply', _fillFrom: header, replyTo: newest });
    gate.resolve(); await Promise.all([filling, second]);
    expect(h.windows[0].replyTo).toBe(newest); expect(h.windows[0].snapshot._quotedHtml).toContain('newest resolved body'); expect(io.calls).toHaveLength(2);
  });
});
it('retains the fill if identity changes before the queued React updater commits', async () => {
  const h = make(); h.full.messageId = '<learned-on-body@example.test>'; let windows = h.windows; const queued = [];
  const controller = createReplyFillController({ getWindows: () => windows, commitWindows: apply => new Promise(resolve => queued.push({ apply, resolve })), getContext: () => io.context, onError: h.onError });
  const filling = controller.fill({ mode: 'reply', _fillFrom: header, replyTo: h.full });
  await vi.waitFor(() => expect(queued).toHaveLength(1));
  windows = windows.map(w => ({ ...w, snapshot: { ...w.snapshot, _accountId: 'two', _fromAddress: two.email, body: '<p>Latest before commit</p>' } }));
  io.context.version = 2;
  { const item = queued.shift(); windows = item.apply(windows); item.resolve(windows); }
  await vi.waitFor(() => expect(queued).toHaveLength(1));
  { const item = queued.shift(); windows = item.apply(windows); item.resolve(windows); } await filling;
  expect(windows[0].replyTo === h.full).toBe(true); expect(windows[0].snapshot._quotedHtml).toContain('full body');
  expect(windows[0].snapshot.body).toBe('<p>Latest before commit</p>'); expect(windows[0].snapshot._draftContent).toBe(h.issued);
  expect(io.calls).toHaveLength(2); expect(h.onError).not.toHaveBeenCalled();
});

it('does not acknowledge a discarded updater evaluation and replays after an async continuation turn', async () => {
  const h = make(); let windows = h.windows; let update; let commit; let settled = false;
  const controller = createReplyFillController({ getWindows: () => windows, getContext: () => io.context, onError: h.onError,
    commitWindows: apply => new Promise(resolve => { update = apply; apply(windows); commit = resolve; }),
  });
  const filling = controller.fill({ mode: 'reply', _fillFrom: header, replyTo: h.full });
  filling.then(() => { settled = true; });
  await vi.waitFor(() => expect(update).toBeTypeOf('function'));
  await new Promise(resolve => setTimeout(resolve, 0));
  const beforeCommit = settled;
  const replayed = update(windows);
  expect({ retiredBeforeCommit: beforeCommit, replayKeepsFullBody: replayed[0].replyTo === h.full }).toEqual({ retiredBeforeCommit: false, replayKeepsFullBody: true });
  windows = replayed; commit?.(windows); await filling;
  expect(windows[0].snapshot._quotedHtml).toContain('full body'); expect(h.onError).not.toHaveBeenCalled();
});
it('keeps newest B associated with H when queued A commits a learned Message-ID first', async () => {
  const h = make(); let windows = h.windows; const queued = [];
  const fullA = { ...h.full, messageId: '<learned@example.test>', html: '<p>older A body</p>' };
  const fullB = { ...fullA, html: '<p>' + '界'.repeat(750000) + 'FINAL_B</p>',
    _threadContext: Array.from({ length: 70 }, (_, i) => ({ ...header, date: `stamp-${i}`, html: `<p>B-context-${i}:` + 'x'.repeat(35000) + `:END-${i}</p>` })) };
  const controller = createReplyFillController({ getWindows: () => windows, commitWindows: apply => new Promise(resolve => queued.push({ apply, resolve })), getContext: () => io.context, onError: h.onError });
  const first = controller.fill({ mode: 'reply', _fillFrom: header, replyTo: fullA });
  await vi.waitFor(() => expect(queued).toHaveLength(1));
  const latest = { ...h.data, to: 'newest-authored@example.test', subject: 'Newest subject', body: '<p>Newest template edit</p>', _accountId: 'two', _fromAddress: two.email };
  windows = windows.map(w => ({ ...w, snapshot: latest, initialData: latest })); io.context.version = 2;
  const second = controller.fill({ mode: 'reply', _fillFrom: header, replyTo: fullB });
  { const item = queued.shift(); windows = item.apply(windows); item.resolve(windows); }
  expect(windows[0].replyTo === fullA).toBe(true);
  await vi.waitFor(() => expect(queued).toHaveLength(1));
  { const item = queued.shift(); windows = item.apply(windows); item.resolve(windows); }
  await Promise.all([first, second]);
  expect(windows[0].replyTo === fullB).toBe(true); expect(windows[0].snapshot._quotedHtml.endsWith(fullB.html)).toBe(true);
  expect(windows[0].snapshot._contextHtml).toContain(':END-69</p>');
  expect(windows[0].snapshot).toMatchObject({ to: latest.to, bcc: latest.bcc, subject: latest.subject, body: latest.body, _accountId: 'two', _fromAddress: two.email, _draftRevision: 9 });
  expect(windows[0].snapshot._draftContent).toBe(h.issued); expect(windows[0].snapshot._baseline).toBe(latest._baseline);
  expect(io.calls).toHaveLength(2); expect(io.calls[1].original.html).toBe(fullB.html); expect(io.calls[1].threadContext).toHaveLength(70);
  expect(h.onError).not.toHaveBeenCalled();
});
it.each(['closed', 'terminal', 'detached', 'replaced'])('refuses the queued A/newest B sequence after the window is %s', async state => {
  const h = make(); let windows = h.windows; const queued = [];
  const fullA = { ...h.full, messageId: '<learned@example.test>' }; const fullB = { ...fullA, html: '<p>newest B</p>' };
  const controller = createReplyFillController({ getWindows: () => windows, commitWindows: apply => new Promise(resolve => queued.push({ apply, resolve })), getContext: () => io.context, onError: h.onError });
  const first = controller.fill({ mode: 'reply', _fillFrom: header, replyTo: fullA });
  await vi.waitFor(() => expect(queued).toHaveLength(1));
  const second = controller.fill({ mode: 'reply', _fillFrom: header, replyTo: fullB });
  windows = state === 'closed' ? [] : windows.map(w => state === 'terminal' ? { ...w, snapshot: { ...w.snapshot, _draftTerminal: 'sent' } }
    : state === 'detached' ? { ...w, detached: true } : { ...w, id: 99, replyTo: fullA });
  const refused = windows;
  { const item = queued.shift(); windows = item.apply(windows); item.resolve(windows); }
  await Promise.all([first, second]);
  expect(windows).toBe(refused); expect(io.calls).toHaveLength(1); expect(queued).toHaveLength(0); expect(h.onError).not.toHaveBeenCalled();
});

// The phone has no `compose.reply_context`: Reply from a list row opened, then said it could not
// prepare the message, because the fill asked for it all the same.
describe('on the phone', () => {
  beforeEach(() => { vi.stubEnv('ARIA_PHONE', 'true'); phoneRpc.mockReset(); });
  afterEach(() => vi.unstubAllEnvs());
  it.each([true, false])('fills the quote from the phone engine (minimized=%s)', async minimized => {
    phoneRpc.mockResolvedValue({ to: 'writer@example.test', subject: 'Re: Original', quote: '<p>full body</p>', quotePending: false });
    const h = make(minimized); await h.fill();
    expect(h.onError).not.toHaveBeenCalled();
    expect(io.calls).toHaveLength(0);
    expect(phoneRpc.mock.calls).toEqual([['mobile.compose.prepare', { accountId: 'one', mode: 'reply', folder: 'INBOX', uid: 7 }]]);
    const window = h.windows[0];
    expect(window.replyTo).toBe(h.full);
    expect(minimized ? window.snapshot._quotedHtml : window.preparedQuote.result.quotedHtml).toBe('<blockquote><p>full body</p></blockquote>');
  });
  it('drops a fill whose reply was closed meanwhile, without a word', async () => {
    const gate = deferred(); phoneRpc.mockReturnValue(gate.promise);
    const h = make(false); const filling = h.fill();
    await vi.waitFor(() => expect(phoneRpc).toHaveBeenCalled());
    h.windows = []; gate.resolve({ quote: '<p>late</p>', quotePending: false }); await filling;
    expect(h.windows).toEqual([]); expect(h.onError).not.toHaveBeenCalled();
  });
});
