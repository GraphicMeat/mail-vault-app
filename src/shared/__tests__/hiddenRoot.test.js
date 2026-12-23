// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { revealRootCss } from '../hiddenRoot.js';
import { buildEmailIframeHtml, getEmailBodyContent } from '../../utils/emailIframeTemplate.js';
import { buildMailFrame } from '../../mobile/mailFrame.js';

// A mail whose own CSS hides its page opens blank. Only the hiding is taken back.
const HIDDEN = '<style>body{display:none}</style><p>hello</p>';
const shows = (html) => /:root:not\(#[^{]*body\{[^}]*display:block!important/.test(html);

describe('a mail that hides its own page', () => {
  it('desktop frame shows it', () => {
    expect(shows(buildEmailIframeHtml({ bodyHtml: getEmailBodyContent(HIDDEN) }))).toBe(true);
  });

  it('phone frame shows it', () => {
    expect(shows(buildMailFrame({ html: HIDDEN }))).toBe(true);
    expect(shows(buildMailFrame({ html: `<html><head><style>body{display:none}</style></head><body><p>hello</p></body></html>` }))).toBe(true);
  });

  it('phone frame: an inline style on <body>, !important or not', () => {
    const out = buildMailFrame({ html: '<body style="display:none!important;color:red"><p>hello</p></body>' });
    expect(shows(out)).toBe(true);
    const body = new DOMParser().parseFromString(out, 'text/html').body;
    expect(body.style.getPropertyPriority('display')).toBe('');
    expect(body.style.color).toBe('red');
  });

  it.each([
    ['html{visibility:hidden}', 'visibility:visible!important'],
    ['@media screen{ HTML , .x { opacity : 0.0 !important } }', 'opacity:1!important'],
    ['body.dark{height:0px;overflow:hidden}', 'height:auto!important'],
    ['table{x:y}/* c } */ :root > body{max-height:0}', 'max-height:none!important'],
    ['body{width:0}', 'width:auto!important'],
  ])('%s', (css, want) => {
    expect(revealRootCss(`<style>${css}</style>x`)).toContain(want);
  });

  it('a class the body carries', () => {
    expect(revealRootCss('<body class="a b"><style>.b{display:none}</style>x</body>')).toContain('display:block');
    expect(revealRootCss('<body class="a"><style>.b{display:none}</style>x</body>')).toBe('');
  });

  it('leaves every other mail alone', () => {
    for (const css of ['.preheader{display:none}', 'body .pre{display:none}', 'body{display:flex;opacity:.9;height:100%;width:600px;max-height:09px}', '@media print{.x{display:none}}']) {
      expect(revealRootCss(`<style>${css}</style>x`)).toBe('');
    }
    expect(revealRootCss('<p>body{display:none}</p>')).toBe('');
    expect(getEmailBodyContent('<style>.preheader{display:none}</style><p>x</p>')).not.toContain('data-mv-reveal');
  });
});
