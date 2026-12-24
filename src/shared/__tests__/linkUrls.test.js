import { describe, it, expect } from 'vitest';
import { hasAddressBody, hrefForUrl, trimUrl } from '../linkUrls';

describe('linkUrls', () => {
  it('trims sentence punctuation and unopened closers', () => {
    expect(trimUrl('https://x.com/a.')).toBe('https://x.com/a');
    expect(trimUrl('https://x.com/a)')).toBe('https://x.com/a');
    expect(trimUrl('https://x.com/a_(b)')).toBe('https://x.com/a_(b)');
    expect(trimUrl('https://x.com/a?!.')).toBe('https://x.com/a');
  });
  it('knows an address body', () => {
    expect(hasAddressBody('www.')).toBe(false);
    expect(hasAddressBody('https://x')).toBe(true);
  });
  it('adds https to www links only', () => {
    expect(hrefForUrl('www.x.com')).toBe('https://www.x.com');
    expect(hrefForUrl('http://x.com')).toBe('http://x.com');
  });
});
