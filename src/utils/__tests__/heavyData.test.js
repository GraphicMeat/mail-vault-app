import { expect, it, vi } from 'vitest';
import { cloneData, contentSignature, createBytesReceiver, createBytesSender, HEAVY, sameData } from '../heavyData';

const photo = letter => letter.repeat(HEAVY + 1);
const content = text => ({ html: 'x', attachments: [{ filename: 'a', content: text }] });

it('copies plain data the way JSON does', () => {
  const value = { a: undefined, b: [undefined, 1, { c: null }], d: () => {}, when: new Date(0) };
  expect(cloneData(value)).toStrictEqual(JSON.parse(JSON.stringify(value)));
});

it('compares data, taking a missing field for an undefined one', () => {
  expect(sameData({ a: [1, { b: undefined }] }, { a: [1, {}] })).toBe(true);
  for (const [a, b] of [[{ a: 1 }, { a: 2 }], [[1], [1, 2]], [[], {}], [null, {}], [{ a: null }, {}]]) expect(sameData(a, b)).toBe(false);
});

it('signs attachment bytes by a fingerprint that survives a restart', () => {
  const signature = contentSignature(content(photo('A')));
  expect(signature.length).toBeLessThan(200);
  expect(contentSignature(content(photo('A')))).toBe(signature);
  expect(contentSignature(content(photo('A').slice(0, -1) + 'B'))).not.toBe(signature);
  // A session saved by an older version holds the whole bytes; one saved now holds the fingerprint.
  expect(contentSignature(JSON.parse(JSON.stringify(content(photo('A')))))).toBe(signature);
  expect(contentSignature(JSON.parse(signature))).toBe(signature);
});

it('reads the bytes of one attachment object once', () => {
  const value = content(photo('A'));
  contentSignature(value);
  const read = vi.spyOn(String.prototype, 'charCodeAt');
  contentSignature(value);
  expect(read).not.toHaveBeenCalled();
  read.mockRestore();
});

it('sends the same bytes once, and again only when delivery failed', () => {
  const sender = createBytesSender(); const receiver = createBytesReceiver();
  const value = { attachments: [{ content: photo('A') }], copy: { content: photo('A') }, body: 'short' };
  const lost = sender.pack(value);
  expect(Object.keys(lost.bytes)).toHaveLength(1);
  const first = sender.pack(value);
  expect(Object.keys(first.bytes)).toHaveLength(1);
  expect(receiver.unpack(first.value, first.bytes)).toEqual(value);
  first.delivered();
  const second = sender.pack({ ...value, body: 'typed' });
  expect(second.bytes).toEqual({});
  expect(JSON.stringify(second.value).length).toBeLessThan(200);
  expect(receiver.unpack(second.value, second.bytes)).toEqual({ ...value, body: 'typed' });
  expect(() => createBytesReceiver().unpack(second.value, second.bytes)).toThrow();
  sender.reset();
  expect(Object.keys(sender.pack(value).bytes)).toHaveLength(1);
});
