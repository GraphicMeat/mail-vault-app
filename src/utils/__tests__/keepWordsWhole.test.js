import { describe, expect, it } from 'vitest';
import { buildEmailIframeHtml, keepWordsWhole } from '../emailIframeTemplate';

describe('keepWordsWhole', () => {
  const price = '<table><tr><td style="word-break:break-word">453,00&nbsp;€</td></tr></table>';

  it('stops a price column from shrinking to one letter', () => {
    expect(buildEmailIframeHtml({ bodyHtml: price })).not.toContain('word-break:break-word');
  });

  // Each of these lets a column shrink to one letter (checked in WebKit).
  it.each(['word-break:break-all', 'overflow-wrap:anywhere'])('covers %s too', (css) => {
    expect(keepWordsWhole(`<td style="${css}">453,00 €</td>`)).not.toContain(css);
  });

  it('covers rules in the mail\'s own style sheet', () => {
    expect(keepWordsWhole('<style>td { word-break: break-word !important; }</style><p>hi</p>'))
      .toBe('<style>td { word-break:normal; }</style><p>hi</p>');
  });

  it('keeps the rule for a mail with a very long word, so it still wraps', () => {
    const url = `<td style="word-break:break-word">https://example.test/${'a'.repeat(60)}</td>`;
    expect(keepWordsWhole(url)).toBe(url);
  });

  it('does not count a long address inside a tag or a style sheet', () => {
    const html = `<style>.${'x'.repeat(60)}{}</style><a href="https://example.test/${'a'.repeat(60)}" style="word-break:break-word">open</a>`;
    expect(keepWordsWhole(html)).toContain('word-break:normal');
  });
});
