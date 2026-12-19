import { expect, it } from 'vitest';
import { rawText } from '../attachmentUtils';

// Read source: a message's raw bytes are UTF-8 more often than not; atob alone read them as Latin-1.
it('shows a raw source\'s UTF-8 as written', () => {
  const b64 = Buffer.from('Subject: Sunday\r\n\r\nWe\u2019ll sit down at one. Ačiū', 'utf8').toString('base64');
  expect(rawText(b64)).toBe('Subject: Sunday\r\n\r\nWe\u2019ll sit down at one. Ačiū');
});

it('keeps an 8-bit Latin-1 message Latin-1', () => {
  const b64 = Buffer.from('Subject: caf\xe9\r\n', 'latin1').toString('base64');
  expect(rawText(b64)).toBe('Subject: caf\u00e9\r\n');
});
