import { afterAll, expect, it } from 'vitest';
import { setLocale } from '../index.js';
import { subjectText } from '../subjectText';

afterAll(() => setLocale('en'));

it('shows a missing subject, and the thread builders\' key for it, in the app\'s language', async () => {
  await setLocale('de');
  const none = subjectText('');
  expect(none).not.toBe('(No subject)');
  expect(subjectText('(No subject)')).toBe(none);
  expect(subjectText('Hallo')).toBe('Hallo');
});
