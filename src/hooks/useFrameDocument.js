import { useFrameEffect } from './useFrameEffect';

// Every build of a mail document has a nonce of its own (emailScriptNonce), in the first thing in
// its head: which build a frame shows can be read off the live document.
const NONCE = /script-src 'nonce-[^']+'/;
const POLL_MS = 500;
const MAX_WRITES = 5;

/**
 * The last document given to a mail frame is the one it shows. WKWebView drops a srcdoc change made
 * a few ms after the one before (a theme toggled twice): the first lands, and the attribute says
 * otherwise. So the live document is read once the frame has loaded, and the last one is written
 * again if it is not there; the frame stays, and the reader's scroll position with it.
 *
 * The poll is for a first document whose `load` waits on slow images. A second write while the
 * first is still under way is harmless: it is the same document.
 */
export function useFrameDocument(iframeRef, srcDoc) {
  useFrameEffect(iframeRef, (iframe) => {
    const wanted = srcDoc?.match(NONCE)?.[0];
    if (!wanted) return undefined;
    let writes = 0;
    let poll = null;
    const stop = () => {
      clearInterval(poll);
      iframe.removeEventListener('load', check);
    };
    function check() {
      const doc = iframe.contentDocument;
      const shown = doc?.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content;
      if (!doc || shown === wanted || writes >= MAX_WRITES) { stop(); return; }
      writes += 1;
      iframe.srcdoc = srcDoc;
    }
    poll = setInterval(check, POLL_MS);
    iframe.addEventListener('load', check);
    return stop;
  }, [srcDoc]);
}
