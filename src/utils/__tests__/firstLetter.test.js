import { describe, expect, it } from 'vitest';
import { firstLetter } from '../firstLetter';
import { getAccountInitial } from '../accountAvatar';
import { getInitials } from '../emailParser';

// Half an emoji renders as a broken glyph in the avatar.
describe('initials of a name that starts with an emoji', () => {
  it('takes whole characters', () => {
    expect(firstLetter('🦊 Fox')).toBe('🦊');
    expect(firstLetter('  anna')).toBe('A');
    expect(firstLetter('')).toBe('?');
    expect(firstLetter(null, 'N')).toBe('N');
  });
  it('is never cut in half in an account or sender avatar', () => {
    expect(getAccountInitial({ email: 'f@x.test' }, '🦊 Fox')).toBe('🦊F');
    expect(getAccountInitial({ email: 'f@x.test' }, '🦊')).toBe('🦊');
    expect(getInitials('🦊 Fox', 'f@x.test')).toBe('🦊F');
    expect(getInitials('🦊', '')).toBe('🦊');
  });
});
