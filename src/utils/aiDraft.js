import { textToHtml } from './textToHtml.js';

// Where the person's own text ends: in front of the `<p></p><p>--</p>` that
// opens the signature (see signatureCaret.js), else the end of the document.
// The blank line that belongs to the signature stays out of it.
function writingEnd(doc) {
  let end = null;
  let prev = null;
  doc.forEach((node, offset, index) => {
    if (end == null && index > 0 && node.textContent.trim() === '--') {
      end = prev.node.childCount === 0 ? prev.offset : offset;
    }
    prev = { node, offset };
  });
  return end ?? doc.content.size;
}

/** What the person wrote, without the signature. */
export const writtenText = ({ state: { doc } }) =>
  doc.textBetween(0, writingEnd(doc), '\n', leaf => (leaf.type.name === 'hardBreak' ? '\n' : '')).trim();

/**
 * Put an AI answer in the draft, as one undo step. A rewrite takes the place of
 * the person's text and keeps the pictures that were in it, under the new
 * text; anything made from the thread (a reply, a summary) is added under what
 * is already written. The signature is never touched.
 */
export function insertAiText(editor, text, { rewrite = false } = {}) {
  const { doc } = editor.state;
  const end = writingEnd(doc);
  const html = textToHtml(text);
  if (!rewrite) return editor.chain().insertContentAt(end, html).run();
  const pictures = [];
  doc.nodesBetween(0, end, node => { if (node.type.name === 'image') pictures.push(node); });
  const kept = pictures.map(node => (node.isInline ? { type: 'paragraph', content: [node.toJSON()] } : node.toJSON()));
  const chain = editor.chain();
  if (kept.length) chain.insertContentAt(end, kept);
  return (end ? chain.insertContentAt({ from: 0, to: end }, html) : chain.insertContentAt(0, html)).run();
}
