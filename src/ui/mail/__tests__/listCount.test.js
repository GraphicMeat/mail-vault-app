import { expect, it } from 'vitest';
import { listCount } from '../VisibleMail.js';

const t = (key, vars) => `${key} ${Object.values(vars).join('/')}`;

it('says a number once: a header beside a reader has room for no more', () => {
  expect(listCount(t, 253, 253, 623, false)).toBe('253 of 623 loaded');
  expect(listCount(t, 12, 253, 623, false)).toBe('common.emailCount 12 · 253 of 623 loaded');
  expect(listCount(t, 12, 253, 623, true)).toBe('list.unread 12 · 253 of 623 loaded');
  expect(listCount(t, 253, 253, 253, false)).toBe('common.emailCount 253');
});
