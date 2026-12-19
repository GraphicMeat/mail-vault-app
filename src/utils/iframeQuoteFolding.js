import { t } from '../i18n/index.js';
// eslint-disable-next-line import/no-unresolved
import foldDetectionRaw from './foldDetection.js?raw';
import { quoteFoldScript, signatureFoldScript } from './frameScriptSources.js';
import { frameScriptTag } from './frameScriptTag.js';

// The fold scripts' text lives in frameScriptSources.js, with the shared
// detection (foldDetection.js, the same file the Blitz pre-pass imports), so the
// iframe and Blitz always fold the same thing. Here: the <script> tag, which
// loads it as a file (frameScriptTag.js) with the labels as data; `inline`
// writes the text in instead (tests run it that way).
// The labels are resolved here, not in the frame: the frame has no `t`.

const inlineWith = (inline, build) => (inline ? (params) => build(foldDetectionRaw, params) : null);

/**
 * Returns the <script> that finds quoted content and makes it collapsible.
 *
 * @param {string} nonce - the frame's CSP nonce; without it the script-src
 *   'nonce-…' policy blocks this <script>, so callers must pass the same value
 *   they gave buildEmailIframeHtml.
 */
export function getQuoteFoldingScript(nonce = '', { inline = false } = {}) {
  return frameScriptTag('quote-folds.js', {
    nonce,
    data: { show: t('util.iframeQuoteFolding.showQuotedText'), hide: t('util.iframeQuoteFolding.hideQuotedText') },
    inline: inlineWith(inline, quoteFoldScript),
  });
}

/**
 * Returns the <script> that handles signatures by the display mode.
 *
 * @param {'smart' | 'always-show' | 'always-hide' | 'collapsed'} mode
 * @param {string} nonce - the frame's CSP nonce (see getQuoteFoldingScript).
 */
export function getSignatureFoldingScript(mode, nonce = '', { inline = false } = {}) {
  if (mode === 'always-show') return '';
  const VALID_MODES = ['smart', 'always-hide', 'collapsed'];
  return frameScriptTag('signature-folds.js', {
    nonce,
    data: {
      mode: VALID_MODES.includes(mode) ? mode : 'collapsed',
      show: t('util.iframeQuoteFolding.showSignature'),
      hide: t('util.iframeQuoteFolding.hideSignature'),
    },
    inline: inlineWith(inline, signatureFoldScript),
  });
}
