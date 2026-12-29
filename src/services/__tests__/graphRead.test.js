import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = { graphGetMessage: vi.fn(), graphCacheMime: vi.fn() };
vi.mock('../api', () => api);
const { readGraphMessage } = await import('../graphRead');

const message = (type, over) => ({ id: 'g', subject: 'Hi', hasAttachments: true, body: { contentType: 'html', content: '<p>cipher</p>' },
  ...(type && { internetMessageHeaders: [{ name: 'Content-Type', value: type }] }), ...over });
const opened = { text: 'clear', html: '<p>clear</p>', attachments: [], hasAttachments: false, smime: { encrypted: 'decrypted', signature: null } };

beforeEach(() => { api.graphGetMessage.mockReset(); api.graphCacheMime.mockReset().mockResolvedValue(opened); });

describe('readGraphMessage', () => {
  it('leaves an ordinary message to Graph', async () => {
    api.graphGetMessage.mockResolvedValue(message('text/html'));
    expect((await readGraphMessage({}, 'g', 'INBOX', 3)).html).toContain('cipher');
    expect(api.graphCacheMime).not.toHaveBeenCalled();
  });

  it.each([
    ['application/pkcs7-mime; smime-type=enveloped-data', {}],
    ['multipart/signed; protocol="application/pkcs7-signature"', {}],
    ['multipart/encrypted', {}],
    [null, { body: { contentType: 'html', content: '' } }],
  ])('opens %s from its own bytes', async (type, over) => {
    api.graphGetMessage.mockResolvedValue(message(type, over));
    const email = await readGraphMessage({ id: 'a' }, 'g', 'INBOX', 3);
    expect(email).toMatchObject({ html: '<p>clear</p>', smime: opened.smime, hasAttachments: false });
    expect(api.graphCacheMime).toHaveBeenCalledWith({ id: 'a' }, 'g', 'INBOX', 3, 'open');
  });

  it('falls back to Graph when the bytes do not come', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.graphGetMessage.mockResolvedValue(message('multipart/signed'));
    api.graphCacheMime.mockRejectedValue(new Error('offline'));
    expect((await readGraphMessage({}, 'g', 'INBOX', 3)).html).toContain('cipher');
  });
});
