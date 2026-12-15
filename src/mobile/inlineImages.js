// Inline `cid:` images in the viewer. The frame loads nothing but inline styles and images by
// `data:` or the shell's `mvpart:` scheme (mailFrame.js CSP). The engine hands over a message's
// inline images (`mobile.message.inlineImages`): those on the phone as `data:` URLs, the others as
// a token each, whose `mvpart:` URL the frame loads by itself: the shell's handler downloads the
// part then (`Engine::inline_part`). So each image arrives on its own, none waits for another,
// and the frame is never rebuilt for one (a rebuild reloads the mail and loses a pinch zoom).
// Remote images stay opt-in: nothing here touches an https URL.
import { useEffect, useMemo, useState } from 'react';
import { daemonCall } from './transport.js';
import { bareContentId, htmlReferencesCid, replaceCidRefs } from '../utils/cidRefs.js';

/** The scheme's URL for a token, as the shell serves it on this platform; null with no shell. */
export function partUrl(token) {
  const convert = typeof window !== 'undefined' ? window.__TAURI__?.core?.convertFileSrc : null;
  return typeof convert === 'function' && token ? convert(token, 'mvpart') : null;
}

/** A reference to the scheme the mail wrote itself: only the app's own tokens may load. */
const MAIL_SCHEME = /(?:mvpart:|(?:https?:)?\/\/mvpart\.localhost)/gi;

/** The parts the html shows by `cid:`. */
export function referencedParts(html, attachments) {
  if (!html || !Array.isArray(attachments)) return [];
  return attachments.filter((a) => a?.contentId && htmlReferencesCid(html, a.contentId));
}

/** `html` without the mail's own `mvpart:` references, and with each `cid:` reference found in
 *  `images` (bare Content-ID -> data: or mvpart: URL) replaced. */
export function withInlineImages(html, images) {
  if (!html) return html;
  const own = html.replace(MAIL_SCHEME, 'blocked:');
  if (!images || Object.keys(images).length === 0) return own;
  return replaceCidRefs(own, (ref) => images[bareContentId(ref)] ?? null);
}

/**
 * The message's inline images as `{contentId: dataUrl}` (null while none are known). Asks the
 * engine only when the html references a part by `cid:`; fetches the ones it lacks, once each.
 */
/**
 * The message's inline images as `{contentId: url}` (null while none are known): a `data:` URL for
 * each on the phone, an `mvpart:` URL for each the frame loads itself. Asks the engine only when
 * the html references a part by `cid:`, once: nothing is fetched here.
 */
export function useInlineImages({ accountId, folder, uid, html, attachments }) {
  const wanted = useMemo(() => referencedParts(html, attachments).length > 0, [html, attachments]);
  const [images, setImages] = useState(null);
  useEffect(() => {
    setImages(null);
    if (!wanted) return undefined;
    let live = true;
    daemonCall('mobile.message.inlineImages', { accountId, folder, uid }).then(
      (got) => {
        if (!live) return;
        const all = { ...(got?.images || {}) };
        for (const [cid, token] of Object.entries(got?.pending || {})) {
          const url = partUrl(token);
          if (url) all[cid] = url;
        }
        setImages(Object.keys(all).length ? all : null);
      },
      () => {},
    );
    return () => { live = false; };
  }, [wanted, accountId, folder, uid]);
  return images;
}
