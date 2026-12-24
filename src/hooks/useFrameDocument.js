import { useLayoutEffect, useRef } from 'react';
import { useFrameEffect } from './useFrameEffect';

// Every build of a mail document has a nonce of its own (emailScriptNonce), in the first thing in
// its head: which build a frame shows can be read off the live document.
const NONCE = /script-src 'nonce-[^']+'/;
const POLL_MS = 500;
const MAX_WRITES = 5;

// A mail scrolls on its root, or on its body (`html, body { height: 100% }`).
const boxes = (doc) => [doc.documentElement, doc.body].filter(Boolean);
const placeOf = (doc) => boxes(doc).flatMap((box) => [box.scrollLeft, box.scrollTop]);
const shownIn = (doc) => doc?.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content;
const samePlace = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const goTo = (doc, place) => boxes(doc).forEach((box, i) => {
  box.scrollLeft = place[i * 2] || 0;
  box.scrollTop = place[i * 2 + 1] || 0;
});

/**
 * The last document given to a mail frame is the one it shows. WKWebView drops a srcdoc change made
 * a few ms after the one before (a theme toggled twice): the first lands, and the attribute says
 * otherwise. So the live document is read once the frame has loaded, and the last one is written
 * again if it is not there; the frame stays, and the reader's scroll position with it.
 *
 * The poll is for a first document whose `load` waits on slow images. A second write while the
 * first is still under way is harmless: it is the same document.
 *
 * `mailKey` names the mail: a new document of the same one opens where the reader had scrolled the
 * last (a frame of a fixed height scrolls inside itself), another mail opens at its top. The place
 * is noted as it is scrolled to, since a new scan brings a new frame and the old document is gone
 * by then.
 */
export function useFrameDocument(iframeRef, srcDoc, mailKey) {
  const place = useRef(null); // where the reader is in this mail
  const watched = useRef(null); // { doc, seen, moved, note, stop }: the document that place is read from

  const unwatch = () => { watched.current?.stop(); watched.current = null; };
  useLayoutEffect(() => () => { unwatch(); place.current = null; }, [mailKey]);

  const watch = (doc) => {
    if (watched.current?.doc !== doc) {
      unwatch();
      const now = { doc, seen: placeOf(doc), moved: false };
      now.note = () => {
        const at = placeOf(doc);
        if (samePlace(at, now.seen)) return;
        now.seen = at;
        now.moved = true;
        place.current = at;
      };
      now.stop = () => doc.removeEventListener('scroll', now.note, true);
      doc.addEventListener('scroll', now.note, true);
      watched.current = now;
      // Scrolled before it was first seen here: the reader is already elsewhere in it.
      if (now.seen.some(Boolean)) { now.moved = true; place.current = now.seen; }
    }
    const now = watched.current;
    now.note(); // WebKit sends no scroll events out of a frame without allow-scripts
    if (now.moved || !place.current) return;
    goTo(doc, place.current);
    now.seen = placeOf(doc);
  };

  useFrameEffect(iframeRef, (iframe) => {
    const wanted = srcDoc?.match(NONCE)?.[0];
    if (!wanted) return undefined;
    // The document being replaced is still there: a scroll whose event has not come yet counts.
    if (watched.current && watched.current.doc === iframe.contentDocument) watched.current.note();
    // The same document under another key: the mail moved to another folder.
    if (shownIn(iframe.contentDocument) === wanted) watch(iframe.contentDocument);
    let writes = 0;
    let poll = null;
    const check = () => {
      const doc = iframe.contentDocument;
      const shown = shownIn(doc);
      if (doc && shown === wanted) watch(doc);
      if (!doc || shown === wanted || writes >= MAX_WRITES) { clearInterval(poll); return; }
      writes += 1;
      iframe.srcdoc = srcDoc;
    };
    poll = setInterval(check, POLL_MS);
    iframe.addEventListener('load', check);
    return () => {
      clearInterval(poll);
      iframe.removeEventListener('load', check);
    };
  }, [srcDoc, mailKey]);
}
