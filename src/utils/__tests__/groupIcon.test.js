import { describe, expect, it } from 'vitest';
import { firstGrapheme, isEmojiGrapheme, normalizeGroupIcon } from '../groupIcon';

describe('group icon', () => {
  it('accepts pictographs, flags, keycaps and ZWJ sequences', () => {
    for (const emoji of ['💼', '❤️', '👍🏽', '🇱🇹', '1️⃣', '👩‍👩‍👧‍👦', '✈️']) expect(isEmojiGrapheme(emoji), emoji).toBe(true);
  });
  it('rejects letters, digits, punctuation and empty text', () => {
    for (const text of ['a', 'Z', '1', '#', '-', '', ' ', 'é', '日']) expect(isEmojiGrapheme(text), text).toBe(false);
  });
  it('firstGrapheme keeps the first user-perceived character', () => {
    expect(firstGrapheme('🏡x')).toBe('🏡');
    expect(firstGrapheme('🇱🇹🇱🇻')).toBe('🇱🇹');
    expect(firstGrapheme('')).toBe('');
  });
  it('normalizeGroupIcon keeps one emoji and drops anything else', () => {
    expect(normalizeGroupIcon(' 🏢 ')).toBe('🏢');
    expect(normalizeGroupIcon('🇱🇹')).toBe('🇱🇹');
    expect(normalizeGroupIcon('a')).toBeNull();
    expect(normalizeGroupIcon('🏢🏠')).toBeNull();
    expect(normalizeGroupIcon('not an emoji at all')).toBeNull();
    expect(normalizeGroupIcon(5)).toBeNull();
  });
});
