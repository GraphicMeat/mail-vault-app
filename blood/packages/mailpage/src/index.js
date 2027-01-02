// mailPage.build: an email's HTML in, the whole document out. Strings only, so any JS engine runs it.
// Most of the document is MailVault's buildEmailIframeHtml (README says what is copied and what differs).
import {
  disarmMeta, flattenNearWhiteBackgrounds, keepImageProportions, keepWordsWhole, mailContent,
  neutralizeEmailDarkScheme, stripInlineColorImportant,
} from './copied/htmlFixes.js';
import { CODE_CSS, darkColors } from './copied/look.js';
// Texts made by build.mjs, already safe inside a <script>.
import pageScript from 'text:page';
import darkReader from 'text:darkreader';

const LABELS = { showQuote: 'Show quoted text', hideQuote: 'Hide quoted text', showSignature: 'Show signature', hideSignature: 'Hide signature' };
const SIGNATURE_MODES = ['smart', 'always-show', 'always-hide', 'collapsed'];

function checkedNonce(nonce) {
  if (nonce === undefined || nonce === null) {
    const c = globalThis.crypto;
    // No weaker fallback: a nonce a mail can guess lets its scripts run.
    if (!c?.getRandomValues) throw new Error('mailPage: this engine makes no random numbers, pass a nonce');
    return Array.from(c.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  if (!/^[A-Za-z0-9_-]{16,}$/.test(nonce)) throw new Error('mailPage: nonce must be 16 or more of A-Z a-z 0-9 _ -');
  return nonce;
}

// Everything is named, because a page of its own inherits no policy. `external` opens what the
// app's policy leaves open to a mail: pictures over https, and Dark Reader's own look at them.
const policy = (nonce, external) => {
  const https = external ? ' https:' : '';
  return `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data: blob: cid:${https}; `
    + `media-src data: blob:; font-src data: blob:; connect-src data: blob:${https}; `
    + "frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
};

// A <link> in a mail can only be a stylesheet the policy refuses, or a preconnect, which no policy covers.
const disarmLink = (html) => html.replace(/<link(?=[\s/>])/gi, '<param');

// As a page of its own a mail's autofocus works, and its field would take the program's keys (j, k).
const disarmFocus = (html) => (/autofocus/i.test(html) ? html.replace(/(<[a-z][^<>]*?[\s"'/])(?=autofocus[\s=/>])/gi, '$1data-mv-') : html);

// The page is measured in a window the program makes as tall as the page, so a length taken from the
// window's height would grow for ever. MailVault measures in a 100 px high frame: 1vh is 1px.
const unitsToPx = (css) => css
  .replace(/(\d)[dsl]?v(?:h|b|min)\b/gi, '$1px')
  .replace(/(\d)[dsl]?vmax\b/gi, '$1vw');
const fixWindowUnits = (html) => (/\dd?s?l?v(?:h|b|m)/i.test(html) ? html
  .replace(/(<style\b[^<>]*>)([\s\S]*?)(<\/style|$)/gi, (_m, open, css, close) => open + unitsToPx(css) + close)
  .replace(/(\sstyle\s*=\s*)("[^"]*"|'[^']*')/gi, (_m, name, css) => name + unitsToPx(css)) : html);

const json = (value) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function build({ html = '', theme = 'light', palette = 'indigo', external = false, nonce, signature = 'smart', labels } = {}) {
  const n = checkedNonce(nonce);
  const dark = theme === 'dark';
  const { body: inner, reveal } = mailContent(html);
  const fixed = keepWordsWhole(keepImageProportions(neutralizeEmailDarkScheme(
    dark ? flattenNearWhiteBackgrounds(stripInlineColorImportant(inner)) : inner,
  )));
  const body = disarmFocus(disarmLink(disarmMeta(fixWindowUnits(fixed))));
  const options = { signature: SIGNATURE_MODES.includes(signature) ? signature : 'collapsed', labels: { ...LABELS, ...labels } };

  // Our scripts stand in the head: an unclosed comment or <style> in the mail would swallow them after it.
  return `<!DOCTYPE html>
<html data-mv-theme="${dark ? 'dark' : 'light'}">
  <head>
    <meta http-equiv="Content-Security-Policy" content="${policy(n, external === true)}">
    <meta charset="UTF-8">
    <base target="_blank">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="color-scheme" content="light">
    <style>
      :root { color-scheme: light; }
      * { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; background: #ffffff; color: #333333; }
      body {
        padding: 24px;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
        font-size: 14px;
        line-height: 1.6;
        word-wrap: break-word;
        overflow-wrap: break-word;
        overflow-x: hidden;
        max-width: 100%;
      }
      html[data-mv-wide] body { overflow: visible !important; }
      @media (max-width: 480px) { body { padding: 16px; } }
      img { max-width: 100%; height: auto; }
      * { overflow-wrap: break-word; word-wrap: break-word; }
      table { max-width: 100% !important; width: auto !important; }
      pre, code { white-space: pre-wrap; overflow-x: auto; max-width: 100%; overflow-wrap: break-word; }
      ${CODE_CSS}
      blockquote { margin-left: 0; padding-left: 1em; border-left: 3px solid #ddd; overflow: hidden; }
      ${reveal}
    </style>
    ${dark ? `<script nonce="${n}">(${darkReader})(${json(darkColors(palette))})</script>` : ''}
    <script nonce="${n}">(${pageScript})(${json(options)})</script>
  </head>
  <body>${body}</body>
</html>`;
}

globalThis.mailPage = { build };
