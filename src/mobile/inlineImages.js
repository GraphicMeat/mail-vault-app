// Inline `cid:` images in the viewer. The frame loads nothing but inline styles and `data:` images
// (mailFrame.js CSP), and attachment bytes never cross the bridge as a file, so the engine hands
// over a message's inline images as `data:` URLs (`mobile.message.inlineImages`) from the files on
// the phone (the offline download's, else the cache), and the html's `cid:` references are
// rewritten to them before the frame is built. An image not on the phone yet is fetched like a
// tapped attachment (`mobile.attachment.fetch`), and the images are asked for again once it is in.
// Remote images stay opt-in: nothing here touches an https URL.
import { useEffect, useMemo, useState } from 'react';
import { daemonCall } from './transport.js';
import { bareContentId, htmlReferencesCid, replaceCidRefs } from '../utils/cidRefs.js';
import { ensureAttachmentEvents, watchJob } from './attachmentJobs.js';

/** The parts the html shows by `cid:`. */
export function referencedParts(html, attachments) {
  if (!html || !Array.isArray(attachments)) return [];
  return attachments.filter((a) => a?.contentId && htmlReferencesCid(html, a.contentId));
}

/** `html` with each `cid:` reference found in `images` (bare Content-ID -> data URL) replaced. */
export function withInlineImages(html, images) {
  if (!html || !images || Object.keys(images).length === 0) return html;
  return replaceCidRefs(html, (ref) => images[bareContentId(ref)] ?? null);
}

/**
 * The message's inline images as `{contentId: dataUrl}` (null while none are known). Asks the
 * engine only when the html references a part by `cid:`; fetches the ones it lacks, once each.
 */
/** The longest the images fetched after the body wait for one another (ms). */
export const INLINE_WAIT_MS = 8000;

export function useInlineImages({ accountId, folder, uid, html, attachments }) {
  const wanted = useMemo(() => referencedParts(html, attachments).length > 0, [html, attachments]);
  const [images, setImages] = useState(null);
  useEffect(() => {
    setImages(null);
    if (!wanted) return undefined;
    let live = true;
    const stops = [];
    const fetching = new Set();
    // Parts still downloading. Each image that arrives on its own would put the mail in a new
    // frame (a reload, a lost pinch zoom) once per image: what was on the phone shows at once,
    // the rest together, once every download has ended.
    let pending = 0;
    let capTimer = null;
    const settled = () => {
      pending -= 1;
      if (pending === 0 && live) {
        clearTimeout(capTimer);
        capTimer = null;
        ask();
      }
    };
    const ask = async () => {
      let got;
      try {
        got = await daemonCall('mobile.message.inlineImages', { accountId, folder, uid });
      } catch {
        return;
      }
      if (!live) return;
      setImages(got?.images && Object.keys(got.images).length ? got.images : null);
      for (const section of got?.missing || []) {
        if (fetching.has(section)) continue;
        fetching.add(section);
        pending += 1;
        // A download that never ends must not hold the others back: what arrived shows by then.
        if (!capTimer) capTimer = setTimeout(() => { capTimer = null; if (live && pending > 0) ask(); }, INLINE_WAIT_MS);
        ensureAttachmentEvents();
        daemonCall('mobile.attachment.fetch', { accountId, folder, uid, section }).then(
          ({ jobId }) => {
            if (!live) return;
            let ended = false;
            stops.push(watchJob(jobId, (kind) => {
              if (ended || (kind !== 'done' && kind !== 'failed')) return;
              ended = true;
              settled();
            }));
          },
          () => settled(),
        );
      }
    };
    ask();
    return () => {
      live = false;
      clearTimeout(capTimer);
      for (const stop of stops) stop();
    };
  }, [wanted, accountId, folder, uid]);
  return images;
}
