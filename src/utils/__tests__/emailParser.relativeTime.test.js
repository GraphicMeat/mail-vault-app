import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { formatRelativeTime } from '../emailParser';
import { formatDateOnly } from '../dateFormat';
import { t } from '../../i18n';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-22T12:00:00Z')); });
afterEach(() => vi.useRealTimers());

// Spam often carries a date years ahead; every such row read "Just now".
it('a mail dated in the future shows its date, not Just now', () => {
  expect(formatRelativeTime('2028-06-27T12:00:00Z')).toBe(formatDateOnly(new Date('2028-06-27T12:00:00Z')));
});
it('a sender clock a little ahead still reads Just now', () => {
  expect(formatRelativeTime('2026-12-22T12:02:00Z')).toBe(t('util.emailParser.justNow'));
});
it('counts one topic as one', () => {
  expect(t('chat.topicsCount', { count: 1 })).toBe('1 topic');
  expect(t('chat.topicsCount', { count: 2 })).toBe('2 topics');
});
