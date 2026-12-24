// Inline `cid:` images in the viewer. The frame loads nothing but inline styles and images by
// `data:` or the shell's `mvpart:` scheme (mailFrame.js CSP). The engine hands over a message's
// inline images (`mobile.message.inlineImages`): those on the phone as `data:` URLs, the others as
// a token each, whose `mvpart:` URL the frame loads by itself: the shell's handler downloads the
// part then (`Engine::inline_part`). So each image arrives on its own, none waits for another,
// and the frame is never rebuilt for one (a rebuild reloads the mail and loses a pinch zoom).
// Remote images stay opt-in: nothing here touches an https URL.
import { htmlReferencesCid } from '../utils/cidRefs.js';

/** The scheme's URL for a token, as the shell serves it on this platform; null with no shell. */
export function partUrl(token) {
  const convert = typeof window !== 'undefined' ? window.__TAURI__?.core?.convertFileSrc : null;
  return typeof convert === 'function' && token ? convert(token, 'mvpart') : null;
}

/** The parts the html shows by `cid:`. */
export function referencedParts(html, attachments) {
  if (!html || !Array.isArray(attachments)) return [];
  return attachments.filter((a) => a?.contentId && htmlReferencesCid(html, a.contentId));
}
