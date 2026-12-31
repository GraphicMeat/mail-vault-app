import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const card = 'website/assets/og-mailvault-blue.png';
const pages = spawnSync('git', ['grep', '-lE', 'og-mailvault-en-v3|mailvaultapp\\.com/og-image\\.png', '--', '*.html', 'scripts/*.cjs', 'scripts/*.py'], { encoding: 'utf8' }).stdout;

describe('link preview picture', () => {
  it('is the blue card on every page', () => {
    expect(pages).toBe('');
    expect(readFileSync('website/index.html', 'utf8')).toContain('https://mailvaultapp.com/assets/og-mailvault-blue.png');
  });

  it('has the size the pages declare, also at the old addresses', () => {
    const png = readFileSync(card);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
    for (const old of ['og-image.png', 'website/og-image.png', 'website/assets/og-mailvault-en-v3.png']) {
      expect(readFileSync(old).equals(png), old).toBe(true);
    }
  });
});

it('the two recoloured blog drawings are fetched again, not taken from a cache', () => {
  for (const page of ['email-stuck-in-the-past', 'inbox-zero-keep-one-senders-emails-in-a-view']) {
    const html = readFileSync(`website/blog/${page}.html`, 'utf8');
    const urls = html.match(new RegExp(`assets/blog/${page}-(?:og|hero)[^"\\s,]*`, 'g'));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter(url => !url.endsWith('?v=blue'))).toEqual([]);
  }
});
