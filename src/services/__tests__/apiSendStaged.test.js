// compose.send answers `mayHaveSent: true` for a send cut off after the server
// may have taken it. sendStaged throws that as an error carrying the flag, so
// the outbox keeps it as uncertain; any other reply passes through unchanged.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSend = vi.fn();
vi.mock('../transport', () => ({ send: (...a) => mockSend(...a) }));

// api.js reads `window.__TAURI__` once, at import.
globalThis.window = { addEventListener: () => {}, removeEventListener: () => {}, ...(globalThis.window || {}), __TAURI__: {} };
const { sendStaged, sendEmail } = await import('../api.js');

const params = { accountId: 'a1', mailbox: 'Sent', uid: 3, messageId: '<m@x>' };

beforeEach(() => { mockSend.mockReset(); });

describe('sendStaged', () => {
  it('throws a may-have-sent reply with the flag and the daemon words', async () => {
    mockSend.mockResolvedValue({ success: false, mayHaveSent: true, error: 'SMTP connection failed: closed' });
    const err = await sendStaged({}, {}, params).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.mayHaveSent).toBe(true);
    expect(err.message).toBe('SMTP connection failed: closed');
  });

  it('throws a send the network stopped with the retry flag', async () => {
    mockSend.mockResolvedValue({ success: false, mayHaveSent: false, retry: true, error: 'connection reset' });
    const err = await sendStaged({}, {}, params).catch(e => e);
    expect(err).toMatchObject({ message: 'connection reset', retry: true });
    expect(err.mayHaveSent).toBeUndefined();
  });

  it('returns a success as it came', async () => {
    const reply = { success: true, mayHaveSent: false, messageId: '250 ok', entry: { uid: 3 } };
    mockSend.mockResolvedValue(reply);
    await expect(sendStaged({}, {}, params)).resolves.toEqual(reply);
  });

  it('leaves a plain error as it was, without the flag', async () => {
    mockSend.mockRejectedValue(new Error('Recipient address rejected'));
    const err = await sendStaged({}, {}, params).catch(e => e);
    expect(err.message).toBe('Recipient address rejected');
    expect(err.mayHaveSent).toBeUndefined();
  });

  // The request may have reached the daemon before the connection died (a
  // crash, a force quit, an update mid-send): the server may have the bytes.
  // Never a plain error the outbox would offer to retry as unsent.
  it('reads a daemon lost mid-send as may-have-sent', async () => {
    mockSend.mockRejectedValue(Object.assign(new Error('The background helper is not running'), { code: 'DAEMON_UNAVAILABLE' }));
    const err = await sendStaged({}, {}, params).catch(e => e);
    expect(err.mayHaveSent).toBe(true);
    expect(err.message).toBe('The background helper is not running');
  });

  it('leaves an outdated daemon a plain error: the send never ran', async () => {
    mockSend.mockRejectedValue(Object.assign(new Error('outdated'), { code: 'DAEMON_OUTDATED' }));
    const err = await sendStaged({}, {}, params).catch(e => e);
    expect(err.mayHaveSent).toBeUndefined();
  });
});

describe('sendEmail', () => {
  it('throws a may-have-sent reply instead of answering it as accepted', async () => {
    mockSend.mockResolvedValue({ success: false, mayHaveSent: true, error: 'SMTP connection failed: closed' });
    const err = await sendEmail({}, {}, null).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.mayHaveSent).toBe(true);
    expect(err.message).toBe('SMTP connection failed: closed');
  });

  it('returns a success as it came', async () => {
    const reply = { success: true, mayHaveSent: false, messageId: '250 ok' };
    mockSend.mockResolvedValue(reply);
    await expect(sendEmail({}, {}, null)).resolves.toEqual(reply);
  });

  it('reads a daemon lost mid-send as may-have-sent', async () => {
    mockSend.mockRejectedValue(Object.assign(new Error('gone'), { code: 'DAEMON_UNAVAILABLE' }));
    const err = await sendEmail({}, {}, null).catch(e => e);
    expect(err.mayHaveSent).toBe(true);
  });
});
