// Account colours: a palette of 12 hues in 4 tones to pick from (Settings > Accounts, groups,
// the phone), while an account that never picked one keeps the colour it was hashed to before
// the palette grew (the hash runs over the first eight only).
import { describe, it, expect } from 'vitest';
import { AVATAR_COLORS, HASHED_COLORS, hashColor } from '../accountAvatar';
import { ACCOUNT_COLORS, accountColor } from '../../mobile/accountColor.js';

const ORIGINAL = ['#8b5cf6', '#ec4899', '#14b8a6', '#06b6d4', '#84cc16', '#64748b', '#d946ef', '#f43f5e'];
const oldHash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) { h = ((h << 5) - h) + s.charCodeAt(i); h |= 0; } return ORIGINAL[Math.abs(h) % ORIGINAL.length]; };

describe('account colour palette', () => {
  it('offers at least 40 distinct colours, 12 hues by 4 tones', () => {
    expect(AVATAR_COLORS.length).toBe(48);
    expect(new Set(AVATAR_COLORS.map((c) => c.toLowerCase())).size).toBe(48);
    for (const c of AVATAR_COLORS) expect(c).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('still offers every colour an account could have been hashed to', () => {
    for (const c of ORIGINAL) expect(AVATAR_COLORS).toContain(c);
  });

  it('keeps every unpicked account on the colour it had', () => {
    expect(HASHED_COLORS).toEqual(ORIGINAL);
    for (const email of ['a1@example.test', 'rokas@example.test', 'x@y.z', 'grace.hopper@gmail.com', 'q']) {
      expect(hashColor(email)).toBe(oldHash(email));
      expect(accountColor({ id: 'i', email })).toBe(oldHash(email));
    }
  });

  it('the phone offers the same palette, from the same module', () => {
    expect(ACCOUNT_COLORS).toBe(AVATAR_COLORS);
  });
});
