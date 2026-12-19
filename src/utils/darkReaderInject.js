// Dark Reader (v4.9.x UMD) helpers for email HTML rendering.
//
// Strategy:
// - In-app frames load it as the file frame/darkreader.js; the file://
//   popup gets the UMD text (Vite ?raw) inline.
// - Callers embed its <script> into the iframe/popup HTML via
//   `getDarkReaderInlineScripts()` — DR runs during page load, so there's
//   no race between the iframe `load` event and React effect setup, and no
//   flash of light content when toggling themes.
// - DR installs a MutationObserver inside the iframe, so any elements we
//   add later (context menus, etc.) also get inverted.
//
// Neutral brightness and contrast preserve the chosen palette's background.
// The same palette colors paint the containing frame and plain-text messages.

// eslint-disable-next-line import/no-unresolved
import darkReaderSource from 'darkreader/darkreader.js?raw';
import { getEmailColors, neutralText } from './mailChrome';
import { darkReaderScript } from './frameScriptSources.js';
import { frameScriptTag } from './frameScriptTag.js';

const DEFAULT_OPTIONS = {
  brightness: 100,
  contrast: 100,
  sepia: 0,
};

/** The options the frame enables Dark Reader with, for `palette`. */
export function darkReaderOptions({ palette = 'indigo', ...options } = {}) {
  const colors = getEmailColors('dark', palette);
  return { ...DEFAULT_OPTIONS, darkSchemeBackgroundColor: colors.background, darkSchemeTextColor: neutralText(colors.text), ...options };
}

// The <script> that runs Dark Reader in an email document, with the frame's
// CSP nonce (the document pins `script-src 'nonce-…'`). It runs as the
// document loads, so there is no race with post-load injection. Dark Reader's
// OWN runtime helper script (the stylesheet-proxy it injects with
// createElement) gets no nonce and is blocked; DR falls back to a rAF
// stylesheet watcher, so theming still applies.
//
// By default the file `frame/darkreader.js` (frameScriptTag.js): a srcdoc
// frame inherits the app page's CSP, which on the phone runs no inline script.
// `inline` writes the text in, for the file:// popup only.
export function getDarkReaderInlineScripts({ palette = 'indigo', nonce = '', inline = false, ...options } = {}) {
  return frameScriptTag('darkreader.js', {
    nonce,
    data: { opts: JSON.stringify(darkReaderOptions({ palette, ...options })) },
    inline: inline ? (params) => darkReaderScript(darkReaderSource, params) : null,
  });
}
