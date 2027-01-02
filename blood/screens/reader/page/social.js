// One mail as a picture to post: today's renderSocialCard.js and buildSocialExport.js, without what isn't built (the window of
// the program as the content, a dark mail, the sender's details, the links, words picked one by one, pictures of the person's own).
import { renderMessageToCanvas } from './copied/export/renderMessageToCanvas.js';
import { EXPORT_HEAD_DARK } from './copied/export/exportDocument.js';
import { redactTree } from './copied/redactDom.js';
import { composeSocialImage } from './copied/social/composeSocialImage.js';
import { SIZE_PRESETS } from './copied/social/socialLayout.js';
import { loadWatermark } from './copied/social/socialWatermark.js';

/** The preview is no bigger than this; the file is. */
const LOOK = { w: 1400, h: 1400 };
// What is drawn of a mail is kept: a new ground or corner only paints around it.
let kept = { key: '', canvas: null };

/** `ready`: a mail as build() has it, masked already when it has to be. */
export async function socialCard(ready, { dark, hideTo, size, background, padding, radius, shadow, chrome, brand }, { width, redact, dict, show }) {
  const key = JSON.stringify([ready.body, ready.doc, dark, hideTo, width, redact?.style]);
  if (kept.key !== key) {
    kept = { key: '', canvas: null };
    // Once more over what is drawn, as today: what slipped through is masked here.
    const more = { message: ready.doc, redactStyle: redact?.style, width, onCloneNode: redact ? (clone) => { redactTree(clone, dict); } : undefined };
    const head = await renderMessageToCanvas({ ...more, part: 'head', theme: dark ? 'dark' : 'light', hideTo, backgroundColor: dark ? EXPORT_HEAD_DARK.bg : '#ffffff' });
    const body = await renderMessageToCanvas({ ...more, part: 'body', bodyHtml: ready.body });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(head.width, body.width);
    canvas.height = head.height + body.height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = dark ? EXPORT_HEAD_DARK.bg : '#ffffff';
    ctx.fillRect(0, 0, canvas.width, head.height);
    ctx.drawImage(head, 0, 0);
    ctx.drawImage(body, 0, head.height);
    kept = { key, canvas };
  }
  const watermark = brand ? await loadWatermark() : null;
  return composeSocialImage({ content: kept.canvas, size: SIZE_PRESETS[size] ?? null, background, padding, radius, shadow, chrome, theme: dark ? 'dark' : 'light', maxSize: show ? LOOK : undefined, watermark });
}
export const forgetCard = () => { kept = { key: '', canvas: null }; };
