// The reader frame's own scripts as text: Dark Reader's start, the quote fold and the signature
// fold. ONE text for two ways of loading it:
//   - a file on the app's origin (scripts/vite-frame-scripts.mjs builds and serves `frame/<name>`),
//     loaded by `<script src nonce data-…>`. A srcdoc frame inherits the app page's CSP, and
//     the phone's allows no inline script, so this is how every in-app frame runs them. Inputs
//     come from the tag's data- attributes (FROM_TAG);
//   - inline, for the file:// "Open in window" popup, which has no origin to load a file from and
//     inherits no policy. Inputs are a JSON object literal in the text.
// No imports and no `import.meta`: the Vite plugin runs this in Node.

export const FRAME_SCRIPT_DIR = 'frame/';
/** Where the external form reads its inputs: its own tag. Through Document.prototype, because a
 *  mail element named `currentScript` (`<img name="currentScript">`) shadows `document.currentScript`. */
export const FROM_TAG = "Object.getOwnPropertyDescriptor(Document.prototype, 'currentScript').get.call(document).dataset";

const stripExports = (source) => source.replace(/^export /gm, '');
const wrap = (params, body) => `(function() {\nvar mvData = ${params} || {};\n${body}\n})();\n`;

// Leaving a mail while its frame loads ends that document with no body, and Dark Reader's ready
// step reads document.body.children (4.9.135 still does). Added first, so it runs before that step.
const SKIP_BODILESS_READY = "document.addEventListener('readystatechange', function(e) { if (!document.body) e.stopImmediatePropagation(); });";

/** Dark Reader's UMD at top level (it defines window.DarkReader), then its start with `opts`. */
export function darkReaderScript(darkReader, params = FROM_TAG) {
  return `${SKIP_BODILESS_READY}\n${darkReader}\n;${wrap(params, `try {
  if (window.DarkReader && typeof window.DarkReader.enable === 'function') window.DarkReader.enable(JSON.parse(mvData.opts));
} catch (e) { console.error('[DarkReader enable]', e); }`)}`;
}

/** The quote fold: `show` / `hide` are the toggle's labels. `foldDetection` is that file's text. */
export function quoteFoldScript(foldDetection, params = FROM_TAG) {
  return wrap(params, `${stripExports(foldDetection)}
  var SHOW = mvData.show, HIDE = mvData.hide;
  function fold(el) {
    el.dataset.quoteFolded = 'true';
    el.style.display = 'none';

    var toggle = document.createElement('div');
    toggle.dataset.quoteToggle = 'true';
    toggle.textContent = '\\u22EF';
    toggle.title = SHOW;
    styleQuoteToggle(toggle, !!document.body && isDarkBackground(getComputedStyle(document.body).backgroundColor));
    toggle.addEventListener('click', function() {
      var visible = el.style.display !== 'none';
      el.style.display = visible ? 'none' : '';
      toggle.textContent = visible ? '\\u22EF' : '\\u25BE ' + HIDE;
      toggle.title = visible ? SHOW : HIDE;
      if (window.parent) {
        window.parent.postMessage({ type: 'iframe-resize', height: document.body.scrollHeight }, '*');
      }
    });
    el.parentNode.insertBefore(toggle, el);
  }
  quoteFoldTargets(document).forEach(fold);`);
}

/** The signature fold: `mode` ('smart' | 'always-hide' | 'collapsed'), `show` / `hide` labels. */
export function signatureFoldScript(foldDetection, params = FROM_TAG) {
  return wrap(params, `${stripExports(foldDetection)}
  var mode = mvData.mode, SHOW_SIG = mvData.show, HIDE_SIG = mvData.hide;
  signatureFoldTargets(document).forEach(function(el) {
    el.dataset.sigFolded = 'true';
    if (mode === 'always-hide') {
      el.style.display = 'none';
      return;
    }
    el.style.display = 'none';
    var toggle = document.createElement('div');
    toggle.textContent = '\\u25B8 ' + SHOW_SIG;
    toggle.style.cssText = SIGNATURE_TOGGLE_CSS;
    toggle.addEventListener('click', function() {
      var visible = el.style.display !== 'none';
      el.style.display = visible ? 'none' : '';
      toggle.textContent = visible ? '\\u25B8 ' + SHOW_SIG : '\\u25BE ' + HIDE_SIG;
      if (window.parent) {
        window.parent.postMessage({ type: 'iframe-resize', height: document.body.scrollHeight }, '*');
      }
    });
    el.parentNode.insertBefore(toggle, el);
  });`);
}

/** Every file, by name under FRAME_SCRIPT_DIR, from the two source texts. */
export const FRAME_SCRIPTS = {
  'darkreader.js': ({ darkReader }) => darkReaderScript(darkReader),
  'quote-folds.js': ({ foldDetection }) => quoteFoldScript(foldDetection),
  'signature-folds.js': ({ foldDetection }) => signatureFoldScript(foldDetection),
};
