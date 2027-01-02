// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonCall as rpc, listen, openFile, pickFiles } from '../../mobile/transport';
import { checkCompose, composeData, handOff, pickAttachments, prepareMessage, saveDraft, submit } from '../compose';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { forgetPictures } from '../../utils/heavyData';
import { t } from '../../i18n';
import { RING_FILL_MS } from '../../components/ui/ProgressRing';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn(async () => ({ id: 1 })), pickFiles: vi.fn(), openFile: vi.fn(), shareFile: vi.fn(), listen: vi.fn() }));
beforeEach(() => { rpc.mockReset(); rpc.mockResolvedValue({ id: 1 }); });

// What ComposeModal hands over (captureSnapshot): `_scheduleDraft` is always there, the picker's
// empty state until a time is picked. `_sendPlan` says whether the user armed one.
const snapshot = { to: 'billing@mock.test', subject: 'Re: Invoice', body: '<p>Thanks</p>',
  _sendPlan: null, _scheduleDraft: { localTime: '', tz: 'Europe/Vilnius' } };
const account = { id: 'a', email: 'luke@mock.test' };
const sent = () => rpc.mock.calls.find(([method]) => method === 'mobile.compose.send')[1];

it('sends now when no time was picked', async () => {
  await submit(snapshot, account);
  expect(sent()).toMatchObject({ accountId: 'a', to: 'billing@mock.test', text: 'Thanks' });
  expect(sent().sendAtMs).toBeUndefined();
});

it('sends now after a picked time was cleared', async () => {
  await submit({ ...snapshot, _scheduleDraft: { localTime: '2099-01-01T09:00', tz: 'Europe/Vilnius' } }, account);
  expect(sent().sendAtMs).toBeUndefined();
});

it('says why it cannot send in the app\'s words, not in English alone', async () => {
  await expect(submit({ ...snapshot, attachments: [{ name: 'a.pdf' }] }, account)).rejects.toThrow('mobile.compose.error.reattach');
  expect(t('mobile.compose.error.reattach')).not.toContain('mobile.');
});

it('sends at the picked time', async () => {
  await submit({ ...snapshot, _sendPlan: { kind: 'at' }, _scheduleDraft: { localTime: '2099-01-01T09:00', tz: 'UTC' } }, account);
  expect(sent().sendAtMs).toBe(Date.UTC(2099, 0, 1, 9));
});

it('sends after the picked delay', async () => {
  const before = Date.now();
  await submit({ ...snapshot, _sendPlan: { kind: 'in', minutes: 5 }, _scheduleDraft: { minutes: 5 } }, account);
  expect(sent().sendAtMs).toBeGreaterThanOrEqual(before + 300000);
});

// ── The quoted original ──
const html = '<p><strong>Original message</strong><br>From: Ann &lt;ann@x.test&gt;<br>Subject: Plans</p><p>Lunch?</p><ul><li>noon</li></ul>';
const prepared = { to: 'ann@x.test', cc: '', subject: 'Re: Plans', quote: html, quoteText: 'Original message\nFrom: Ann', quotePending: false, inReplyTo: '', references: '', attachments: [], pending: [] };
const replyTo = { _accountId: 'a', _mailbox: 'INBOX', uid: 7 };

it('quotes the body of an HTML-only mail, line by line', async () => {
  rpc.mockResolvedValueOnce(prepared);
  const { quotedHtml } = await prepareMessage({ replyTo, mode: 'reply', accountId: 'a' });
  await submit({ ...snapshot, _quotedHtml: quotedHtml }, account);
  expect(sent().text).toBe('Thanks\n\n> Original message\n> From: Ann <ann@x.test>\n> Subject: Plans\n> Lunch?\n> - noon');
});

it('forwards the original as it is, not as a quote', async () => {
  rpc.mockResolvedValueOnce(prepared);
  const { quotedHtml } = await prepareMessage({ replyTo, mode: 'forward', accountId: 'a' });
  expect(quotedHtml).toBe(html);
});

// The engine answers in 3 s whatever the network does: the text may still be on its way.
it('waits for a body still downloading, and never forwards a mail without it', async () => {
  rpc.mockResolvedValueOnce({ ...prepared, quote: '', quotePending: true }).mockResolvedValueOnce(prepared);
  expect((await prepareMessage({ replyTo, mode: 'forward', accountId: 'a' })).quotedHtml).toBe(html);
  rpc.mockResolvedValue({ ...prepared, quote: '', quotePending: true });
  await expect(prepareMessage({ replyTo, mode: 'forward', accountId: 'a' })).rejects.toThrow('compose.preparationUnavailable');
});

// Sender switched to another of the user's accounts: the original is still where it was. Asked of the
// new sender's account, uid 7 there is another mail, or none, and Send stayed off.
it('reads the original from its own account when another account answers', async () => {
  rpc.mockResolvedValueOnce(prepared);
  const result = await prepareMessage({ replyTo, mode: 'reply', accountId: 'b' });
  expect(rpc.mock.calls[0]).toEqual(['mobile.compose.prepare', { accountId: 'a', mode: 'reply', folder: 'INBOX', uid: 7 }]);
  expect(result.accountId).toBe('b');
});

// ── Pictures in the text ──
describe('pictures in the text', () => {
  const uri = `data:image/png;base64,${'Y2F0'.repeat(60000)}`;
  const body = `<p><b>Look</b></p><p><img src="${uri}" alt="cat.png"></p>`;
  let files, refuse;
  const calls = method => rpc.mock.calls.filter(([m]) => m === method).map(([, params]) => params);
  beforeEach(() => {
    forgetPictures();
    files = {};
    refuse = 0;
    let n = 0;
    rpc.mockImplementation(async (method, params) => {
      if (method === 'mobile.compose.addPicture') {
        const handle = `out/${++n}/${params.name}`;
        files[handle] = params.content;
        return { handle, name: params.name, size: 3, mime: params.mime };
      }
      if (method === 'mobile.compose.picture') {
        if (!files[params.handle]) throw Object.assign(new Error('gone'), { code: 'ATTACHMENT_MISSING' });
        return { content: files[params.handle] };
      }
      if (method === 'mobile.compose.send' && refuse-- > 0) throw Object.assign(new Error('gone'), { code: 'ATTACHMENT_MISSING' });
      if (method === 'mobile.drafts.save') return { id: 'drf_1', missing: params.attachments.map(a => a.handle).filter(h => !files[h]) };
      return { id: 'x' };
    });
  });
  const draft = html => saveDraft({ draftId: 'p1', revision: 1, accountId: 'a', fromAddress: '', snapshot: { text: 'Look', html, attachments: [] } });

  it('sends the formatted message, each picture a file beside it', async () => {
    await submit({ ...snapshot, body: body + body }, account);
    const { html, text, attachments } = sent();
    expect(text).toContain('Look');
    expect(html).toContain('<b>Look</b>');
    expect(html).not.toMatch(/data:|mv-picture:/);
    expect(attachments).toEqual([{ handle: 'out/1/cat.png', name: 'cat.png', size: 3, mime: 'image/png', cid: expect.stringMatching(/@mailvault\.inline$/) }]);
    expect(html.split(`src="cid:${attachments[0].cid}"`)).toHaveLength(3);
  });

  it('keeps a draft\'s pictures as files, once each, and reopens it with them', async () => {
    await draft(body);
    await draft(body);
    expect(calls('mobile.compose.addPicture')).toHaveLength(1);
    const message = calls('mobile.drafts.save')[1];
    expect(message.html).not.toMatch(/data:|mv-picture:/);
    forgetPictures();
    const reopened = await composeData({ ...message, accountId: 'a' });
    expect(reopened.body).toContain(uri);
    expect(reopened.attachments).toEqual([]);
    await draft(reopened.body);
    expect(calls('mobile.compose.addPicture'), 'the file it came from is used again').toHaveLength(1);
  });

  it('keeps a picture again when its file went with the draft', async () => {
    await draft(body);
    files = {};
    await draft(body);
    expect(calls('mobile.drafts.save').at(-1).attachments[0].handle).toBe('out/2/cat.png');
    refuse = 1;
    await submit({ ...snapshot, body }, account);
    expect(calls('mobile.compose.send').at(-1).attachments[0].handle).toBe('out/3/cat.png');
  });

  it('never sends a message without a picture that is gone, and names it', async () => {
    await draft(body);
    const message = calls('mobile.drafts.save')[0];
    files = {};
    forgetPictures();
    const reopened = await composeData({ ...message, accountId: 'a' });
    await expect(submit({ ...snapshot, body: reopened.body }, account)).rejects.toThrow(/cat\.png/);
    await expect(submit({ ...snapshot, body: '<img src="mv-picture:9-a-b" alt="dog.png">' }, account)).rejects.toThrow(/dog\.png/);
    expect(calls('mobile.compose.send')).toEqual([]);
  });

  it('answers a mail whose own pictures are not on hand', async () => {
    await submit({ ...snapshot, body, _quotedHtml: '<p>Old <img src="cid:theirs@mailvault.inline"></p>' }, account);
    expect(sent().html).toContain('<blockquote>');
    expect(sent().attachments).toHaveLength(1);
  });

  it('finds the draft of a restored compose by its own id', async () => {
    await saveDraft({ draftId: '0123abcd-89ab-4def-8123-456789abcdef', revision: 1, accountId: 'a', fromAddress: '', snapshot: { text: 'x', attachments: [] } });
    expect(calls('mobile.drafts.save')[0].id).toBe('drf_0123abcd89ab4def');
  });
});

// ── Forwarded files ──
// ComposeModal lists the original's parts by where they came from (`_source`), with no file: the
// engine copies each into the phone's outgoing files, once it is downloaded.
const part = { filename: 'invoice.pdf', contentType: 'application/pdf', size: 9, isFromOriginal: true,
  _source: { accountId: 'a', mailbox: 'INBOX', uid: 7, attachmentIndex: 1 } };
// One subscription for the page's life (attachmentJobs).
const events = {};
function engine({ downloads = true } = {}) {
  let here = false;
  listen.mockImplementation((name, fn) => { events[name] = fn; });
  rpc.mockImplementation(async (method) => {
    if (method === 'mobile.message.body') return { attachments: [{ section: '2' }, { section: '3' }] };
    if (method === 'mobile.compose.prepare') return here
      ? { ...prepared, attachments: [{ handle: 'out/ab/invoice.pdf', name: 'invoice.pdf', size: 6, mime: 'application/pdf', section: '3' }] }
      : { ...prepared, pending: [{ section: '2', filename: 'logo.png' }, { section: '3', filename: 'invoice.pdf' }] };
    if (method === 'mobile.attachment.fetch') {
      here = downloads;
      setTimeout(() => events[`mobile.attachment.${downloads ? 'done' : 'failed'}`]({ jobId: 'j', code: 'TIMEOUT' }));
      return { jobId: 'j' };
    }
    return { id: 'drf_1' };
  });
}

it('sends a forwarded file, downloading it first', async () => {
  engine();
  await submit({ ...snapshot, _draftId: 'd1', attachments: [part] }, account);
  expect(rpc.mock.calls.filter(([m]) => m === 'mobile.attachment.fetch')).toEqual([
    ['mobile.attachment.fetch', { accountId: 'a', folder: 'INBOX', uid: 7, section: '3' }]]);
  expect(sent().attachments).toEqual([{ handle: 'out/ab/invoice.pdf', name: 'invoice.pdf', size: 6, mime: 'application/pdf' }]);
});

it('does not send a forward whose file cannot be had, and names it', async () => {
  engine({ downloads: false });
  await expect(submit({ ...snapshot, _draftId: 'd2', attachments: [part] }, account)).rejects.toThrow(/invoice\.pdf/);
  expect(rpc.mock.calls.some(([m]) => m === 'mobile.compose.send')).toBe(false);
});

it('saves the draft of a forward, with the file once per compose', async () => {
  engine();
  const save = () => saveDraft({ draftId: 'd3', revision: 1, accountId: 'a', fromAddress: 'luke@mock.test', snapshot: { to: '', text: 'x', attachments: [part] } });
  await save();
  await save();
  const saves = rpc.mock.calls.filter(([m]) => m === 'mobile.drafts.save');
  expect(saves).toHaveLength(2);
  expect(saves[1][1].attachments[0].handle).toBe('out/ab/invoice.pdf');
  expect(rpc.mock.calls.filter(([m]) => m === 'mobile.compose.prepare')).toHaveLength(2);
});

it('keeps a forwarded file it could not get yet in the draft, for the reopened one to send', async () => {
  engine({ downloads: false });
  await saveDraft({ draftId: 'd4', revision: 1, accountId: 'a', fromAddress: '', snapshot: { to: '', text: 'x', attachments: [part] } });
  const saved = rpc.mock.calls.find(([m]) => m === 'mobile.drafts.save')[1];
  expect(saved.attachments).toEqual([]);
  const reopened = await composeData(saved);
  engine();
  await submit({ ...snapshot, _draftId: 'd5', attachments: reopened.attachments }, account);
  expect(sent().attachments).toEqual([{ handle: 'out/ab/invoice.pdf', name: 'invoice.pdf', size: 6, mime: 'application/pdf' }]);
});

it('names an attachment whose file is gone from the saved draft', async () => {
  rpc.mockResolvedValue({ id: 'drf_1', missing: ['out/ab/plan.pdf'] });
  const attachments = [{ handle: 'out/ab/plan.pdf', filename: 'plan.pdf', size: 3, contentType: 'application/pdf' }];
  expect(await saveDraft({ draftId: 'd6', revision: 1, accountId: 'a', fromAddress: '', snapshot: { text: 'x', attachments } }))
    .toMatchObject({ omittedAttachments: ['plan.pdf'] });
});

// ── A tapped attachment ──
describe('a tapped attachment', () => {
  const at = { accountId: 'a', mailbox: 'INBOX', uid: 7 };
  const file = { filename: 'clip.mp4', section: '3' };
  const tick = (kind, data) => events[`mobile.attachment.${kind}`]({ jobId: 'big', ...data });
  let here;
  beforeEach(() => {
    engine();
    here = false;
    rpc.mockImplementation(async (method) => {
      if (method === 'mobile.attachment.local') return here ? { path: '/att/x' } : {};
      return { jobId: 'big' };
    });
  });
  afterEach(() => vi.useRealTimers());

  it('reports how much has arrived, as it arrives', async () => {
    const seen = [];
    const done = handOff(at, file, false, (part) => seen.push(part));
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('mobile.attachment.fetch', expect.anything()));
    tick('progress', { received: 25, total: 100 });
    tick('progress', { received: 80, total: 100 });
    // A server's size can be short of what it sends, or missing.
    tick('progress', { received: 120, total: 100 });
    tick('progress', { received: 130, total: 0 });
    here = true;
    tick('done', {});
    await done;
    // The end is always told, whatever the last chunk said.
    expect(seen).toEqual([0.25, 0.8, 1, 1]);
  });

  // A small file sends no progress, and one already on the phone downloads nothing.
  it.each([['just downloaded', false], ['already on the phone', true]])('lets the ring fill before it opens a file %s', async (_, there) => {
    vi.useFakeTimers();
    openFile.mockClear();
    here = there;
    const seen = [];
    const done = handOff(at, file, false, (part) => seen.push(part));
    await vi.advanceTimersByTimeAsync(0);
    if (!there) { here = true; tick('done', {}); }
    await vi.advanceTimersByTimeAsync(RING_FILL_MS);
    expect(seen).toEqual([1]);
    expect(openFile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(openFile).toHaveBeenCalledTimes(1);
  });

  it('gives up on silence, not on a long download', async () => {
    vi.useFakeTimers();
    const ended = vi.fn();
    handOff(at, file, false).then(ended, ended);
    await vi.advanceTimersByTimeAsync(60000);
    tick('progress', { received: 25, total: 100 });
    await vi.advanceTimersByTimeAsync(60000);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(31000);
    expect(ended.mock.calls[0][0].message).toBe('Attachment download timed out');
  });
});

// Settings > Behavior > Send Delay was not read: the mail left at once and nothing offered Undo.
describe('the send delay', () => {
  const pending = () => useMailStore.getState().pendingSends;
  let undone;
  beforeEach(() => {
    undone = true;
    useSettingsStore.getState().setSendDelay(15);
    rpc.mockImplementation(async (method) => ({
      'mobile.compose.send': { id: 'out_1' }, 'mobile.drafts.save': { id: 'drf_9' }, 'mobile.outbox.undo': { undone },
      'mobile.drafts.get': { id: 'drf_9', accountId: 'a', from: 'luke@mock.test', to: 'billing@mock.test', subject: 'Re: Invoice', text: 'Thanks' },
    })[method] ?? {});
  });
  afterEach(() => { useSettingsStore.getState().setSendDelay(0); useMailStore.setState({ pendingSends: [], pendingSend: null }); });

  it('holds the message in the outbox and offers Undo that long', async () => {
    const before = Date.now();
    await submit(snapshot, account);
    expect(sent().sendAtMs).toBeGreaterThanOrEqual(before + 15000);
    expect(pending()).toMatchObject([{ delay: expect.closeTo(15, 0), composeState: { initialData: { subject: 'Re: Invoice' } } }]);
  });

  it('does not add to a time the user picked', async () => {
    await submit({ ...snapshot, _sendPlan: { kind: 'at' }, _scheduleDraft: { localTime: '2099-01-01T09:00', tz: 'UTC' } }, account);
    expect(sent().sendAtMs).toBe(Date.UTC(2099, 0, 1, 9));
    expect(pending()).toEqual([]);
  });

  it('takes the message back as a draft, saved before the held one goes', async () => {
    await submit(snapshot, account);
    rpc.mockClear();
    const reopened = await useMailStore.getState().cancelPendingSend();
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['mobile.drafts.save', 'mobile.outbox.undo', 'mobile.drafts.get']);
    expect(rpc.mock.calls[0][1]).toMatchObject({ accountId: 'a', from: 'luke@mock.test', to: 'billing@mock.test', text: 'Thanks' });
    expect(rpc.mock.calls[1][1]).toEqual({ id: 'out_1' });
    expect(reopened.initialData).toMatchObject({ _draftId: 'drf_9', subject: 'Re: Invoice', body: 'Thanks' });
    expect(pending()).toEqual([]);
  });

  it('keeps the reminder the message was sent with', async () => {
    await submit({ ...snapshot, _remindDays: 3 }, account);
    expect(sent().remindAfterDays).toBe(3);
    expect((await useMailStore.getState().cancelPendingSend()).initialData._remindDays).toBe(3);
  });

  it('says so when the message has already gone, and leaves no second copy', async () => {
    undone = false;
    const said = vi.fn();
    window.addEventListener('aria-phone-error', said, { once: true });
    await submit(snapshot, account);
    expect(await useMailStore.getState().cancelPendingSend()).toBeNull();
    expect(rpc).toHaveBeenCalledWith('mobile.drafts.delete', { id: 'drf_9' });
    expect(said.mock.calls[0][0].detail).toBe(t('mobile.undoSend.tooLate'));
  });

  it('keeps the message when the draft cannot be saved', async () => {
    await submit(snapshot, account);
    rpc.mockReset();
    rpc.mockRejectedValue(new Error('disk full'));
    expect(await useMailStore.getState().cancelPendingSend()).toBeNull();
    expect(rpc).not.toHaveBeenCalledWith('mobile.outbox.undo', expect.anything());
  });
});

// ── Faults read in code 2026-12-30 ──
it('quotes only what was selected in the original', async () => {
  rpc.mockResolvedValueOnce(prepared);
  await prepareMessage({ replyTo: { ...replyTo, _selectedQuoteHtml: 'noon' }, mode: 'reply', accountId: 'a' });
  expect(rpc.mock.calls[0][1]).toEqual({ accountId: 'a', mode: 'reply', folder: 'INBOX', uid: 7, selectedQuoteHtml: 'noon' });
});

it('attaches from the photos as from the files', async () => {
  pickFiles.mockResolvedValue([{ handle: 'out/1/a.jpg', name: 'a.jpg', size: 3, mime: 'image/jpeg' }]);
  expect(await pickAttachments('photos')).toMatchObject([{ filename: 'a.jpg', contentType: 'image/jpeg', handle: 'out/1/a.jpg' }]);
  expect(pickFiles).toHaveBeenCalledWith('photos');
});

describe('before a message goes', () => {
  const input = { accountId: 'a', to: 'x@y.test', mode: 'reply', authoredBodyText: 'See the attached plan', attachmentCount: 0 };
  const premium = { billingProfile: { hasSubscription: true, status: 'active' } };
  beforeEach(() => { vi.stubEnv('ARIA_PHONE', 'true'); useSettingsStore.setState({ attachmentReminder: true, ...premium }); });
  afterEach(() => { vi.unstubAllEnvs(); useSettingsStore.setState({ attachmentReminder: true, billingProfile: null }); });

  it('asks once about an attachment it mentions and does not have', async () => {
    expect(await checkCompose(input)).toEqual({ kind: 'confirm_attachment' });
    expect((await checkCompose({ ...input, sendAnyway: true })).kind).toBe('ready');
    expect((await checkCompose({ ...input, attachmentCount: 1 })).kind).toBe('ready');
    // A reply's subject is the original's.
    expect((await checkCompose({ ...input, authoredBodyText: 'ok', subject: 'Re: attached plan' })).kind).toBe('ready');
    useSettingsStore.setState({ attachmentReminder: false });
    expect((await checkCompose(input)).kind).toBe('ready');
    useSettingsStore.setState({ attachmentReminder: true, billingProfile: null });
    expect((await checkCompose(input)).kind).toBe('ready');
  });

  it('refuses a time more than a day away in the app\'s words', async () => {
    const at = ms => ({ ...input, authoredBodyText: 'ok', sendPlan: { kind: 'at' },
      scheduleDraft: { localTime: new Date(Date.now() + ms).toISOString().slice(0, 16), tz: 'UTC' } });
    expect((await checkCompose(at(23 * 3_600_000))).kind).toBe('ready');
    expect(await checkCompose(at(25 * 3_600_000))).toEqual({ kind: 'invalid', key: 'mobile.compose.error.SCHEDULE_TOO_FAR' });
  });
});

it.each([
  ['PREMIUM_REQUIRED', 'a send more than 5 minutes ahead needs Premium', 'mobile.compose.error.PREMIUM_REQUIRED'],
  ['SCHEDULE_TOO_FAR', 'a send can be held back for at most a day', 'mobile.compose.error.SCHEDULE_TOO_FAR'],
  ['INVALID', 'the account does not send from that address', 'compose.noSendFromAddress'],
  ['INVALID', 'to: not an address', 'mobile.compose.error.INVALID'],
])('says %s (%s) in the app\'s words', async (code, message, key) => {
  rpc.mockRejectedValueOnce(Object.assign(new Error(message), { code }));
  await expect(submit(snapshot, account)).rejects.toThrow(t(key));
});

it('names the account\'s own limit when attachments are too large', async () => {
  rpc.mockRejectedValueOnce(Object.assign(new Error('attachments are 9 bytes'), { code: 'TOO_LARGE', data: { limitBytes: 3 * 1024 * 1024 } }));
  await expect(submit(snapshot, account)).rejects.toThrow(/3(\.0)? MB/);
});
