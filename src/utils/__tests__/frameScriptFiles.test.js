// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { buildEmailIframeHtml, emailScriptNonce } from '../emailIframeTemplate';
import { getQuoteFoldingScript, getSignatureFoldingScript } from '../iframeQuoteFolding';
import { getDarkReaderInlineScripts } from '../darkReaderInject';
import { darkReaderScript } from '../frameScriptSources';

// A srcdoc frame inherits the app page's CSP, and the phone's is `script-src 'self'`: an inline
// script never runs there, nonce or not (WebKit, checked). So the reader frame's own scripts are
// files on the app's origin, each stamped with the frame's nonce, their inputs in data- attributes.
// Only the file:// "Open in window" popup, which inherits no policy, keeps them inline.

// Not a static import: before the plugin existed this file must still load and fail on an assertion.
const PLUGIN = '../../../scripts/vite-frame-scripts.mjs';
const loadPlugin = () => import(/* @vite-ignore */ PLUGIN).catch(() => null);
const scriptsOf = (html) => [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('script')];

describe('the reader frame loads its own scripts as files', () => {
  it('Dark Reader and both folds are nonced files under /frame/, with no inline text', () => {
    const nonce = emailScriptNonce();
    const html = buildEmailIframeHtml({
      bodyHtml: '<p>hi</p>',
      themeTag: 'dark',
      extraHead: getDarkReaderInlineScripts({ palette: 'indigo', nonce }),
      extraBody: `${getQuoteFoldingScript(nonce)}${getSignatureFoldingScript('collapsed', nonce)}`,
      nonce,
    });
    const scripts = scriptsOf(html);
    expect(scripts.map((s) => s.getAttribute('src'))).toEqual(['/frame/darkreader.js', '/frame/quote-folds.js', '/frame/signature-folds.js']);
    for (const s of scripts) {
      expect(s.getAttribute('nonce')).toBe(nonce);
      expect(s.textContent).toBe('');
    }
  });

  it('passes the palette, labels and mode as data, escaped', () => {
    const [dr] = scriptsOf(getDarkReaderInlineScripts({ palette: 'indigo', nonce: 'n' }));
    expect(JSON.parse(dr.dataset.opts)).toMatchObject({ brightness: 100, darkSchemeBackgroundColor: expect.any(String) });
    const [sig] = scriptsOf(getSignatureFoldingScript('always-hide', 'n'));
    expect(sig.dataset.mode).toBe('always-hide');
    const [quote] = scriptsOf(getQuoteFoldingScript('n'));
    expect(quote.dataset.show).toBe('Show quoted text');
  });

  it('keeps Dark Reader inline for the file:// popup, which has no origin to load from', () => {
    const [lib, enable] = scriptsOf(getDarkReaderInlineScripts({ palette: 'indigo', nonce: 'n', inline: true }));
    expect(lib.hasAttribute('src')).toBe(false);
    expect(lib.textContent).toContain('DarkReader');
    expect(enable?.textContent ?? lib.textContent).toContain('enable');
  });
});

describe('a frame dropped while it loads', () => {
  // Leaving a mail ends its document's load: readystatechange fires, in a document with no body yet.
  // Dark Reader reads document.body.children there and threw.
  const readyCalls = (doc) => {
    const calls = [];
    const library = "document.addEventListener('readystatechange', () => calls.push(document.body.children.length));";
    // eslint-disable-next-line no-new-func
    new Function('document', 'window', 'calls', darkReaderScript(library, '{}'))(doc, {}, calls);
    doc.dispatchEvent(new Event('readystatechange'));
    return calls;
  };

  it('does not tell Dark Reader the document is ready while it has no body', () => {
    const doc = document.implementation.createHTMLDocument('');
    const ready = vi.fn();
    doc.body.remove();
    expect(readyCalls(doc)).toEqual([]);
    doc.addEventListener('readystatechange', ready);
    doc.dispatchEvent(new Event('readystatechange'));
    expect(ready).not.toHaveBeenCalled();
  });

  it('tells it as before once there is a body', () => {
    expect(readyCalls(document.implementation.createHTMLDocument(''))).toEqual([0]);
  });
});

describe('the build serves those files', () => {
  it('emits darkreader.js, quote-folds.js and signature-folds.js under frame/', async () => {
    const mod = await loadPlugin();
    expect(typeof mod?.frameScripts).toBe('function');
    const emitted = {};
    mod.frameScripts().generateBundle.call({ emitFile: (f) => { emitted[f.fileName] = String(f.source); } });
    expect(Object.keys(emitted).sort()).toEqual(['frame/darkreader.js', 'frame/quote-folds.js', 'frame/signature-folds.js']);
    expect(emitted['frame/darkreader.js']).toContain('DarkReader.enable');
    for (const source of Object.values(emitted)) expect(source).toContain("Object.getOwnPropertyDescriptor(Document.prototype, 'currentScript')");
  });

  it('runs the emitted quote fold with its labels from the tag', async () => {
    const mod = await loadPlugin();
    const emitted = {};
    mod?.frameScripts().generateBundle.call({ emitFile: (f) => { emitted[f.fileName] = String(f.source); } });
    document.body.innerHTML = '<div>New</div><blockquote class="gmail_quote">Old</blockquote>';
    const tag = document.createElement('script');
    tag.dataset.show = 'SHOW';
    tag.dataset.hide = 'HIDE';
    // The mail's own element named currentScript must not stand in for the tag.
    document.body.insertAdjacentHTML('afterbegin', '<img name="currentScript" data-show="MAIL">');
    const real = Object.getOwnPropertyDescriptor(Document.prototype, 'currentScript');
    Object.defineProperty(Document.prototype, 'currentScript', { configurable: true, get: () => tag });
    try {
      // eslint-disable-next-line no-new-func
      new Function(emitted['frame/quote-folds.js'] ?? '')();
    } finally {
      Object.defineProperty(Document.prototype, 'currentScript', real);
    }
    expect(document.querySelector('[data-quote-toggle]')?.title).toBe('SHOW');
  });
});
