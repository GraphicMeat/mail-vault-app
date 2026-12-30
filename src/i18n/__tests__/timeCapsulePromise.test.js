import { describe, it, expect } from 'vitest';
import en from '../locales/en.json';

// A snapshot is a list of saved mail: Time Capsule has no restore, so no text may sell one.
describe('Time Capsule text', () => {
  it('never offers to restore an email', () => {
    const texts = Object.entries(en).filter(([key]) => /timeCapsule/i.test(key));
    expect(texts.length).toBeGreaterThan(20);
    for (const [key, text] of texts) {
      expect(text.replace('does not restore', ''), key).not.toMatch(/restor|one click/i);
    }
  });
});
