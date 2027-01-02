// The compose editor of components/RichTextEditor.jsx without React or its
// toolbar, behind a message bridge. Its floating parts are in menus.js. src/app/ is the app's own
// source, unchanged.
import { Editor } from '@tiptap/core';
import { NodeSelection, Selection } from '@tiptap/pm/state';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { editorExtensions, editorHtml, padEmptyLines } from './app/editorHtml';
import { applyLink, linkRangeAt, removeLink, removeLinkWithText } from './app/editorLinks';
import { forgetPictures, restorePictures } from './app/heavyData';
import { signatureCaretPos } from './app/signatureCaret';
import { SlashMenu } from './app/slashMenuExtension';
import { menus } from './menus';

const post = message => window.webkit?.messageHandlers?.host?.postMessage(message);
const isImageFile = file => /^image\//.test(file.type || '');

let placeholder = 'Write your message...';
let spellcheck = true;

const attributes = () => ({
  role: 'textbox', 'aria-label': placeholder, 'aria-multiline': 'true', spellcheck: String(spellcheck),
});

const readAsDataUrl = file => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

// RichTextEditor.jsx caretAfterImages and insertImages, as compose runs them.
function caretAfterImages() {
  const { selection, doc } = editor.state;
  if (!(selection instanceof NodeSelection)) return;
  const at = selection.to;
  const next = doc.nodeAt(at);
  if (next?.isTextblock && !next.content.size) editor.commands.setTextSelection(at + 1);
  else editor.chain().insertContentAt(at, { type: 'paragraph' }).setTextSelection(at + 1).run();
}

function insertImages(images, pos) {
  const nodes = images.map(({ src, name }) => ({ type: 'image', attrs: { src, alt: name, title: name } }));
  editor.chain().insertContentAt(pos ?? editor.state.selection.to, nodes).run();
  caretAfterImages();
  editor.commands.focus();
}

async function insertImageFiles(files, pos) {
  if (!files.length) return;
  const srcs = await Promise.all(files.map(readAsDataUrl)); // keep drop order
  insertImages(srcs.map((src, i) => ({ src, name: files[i].name })), pos);
  for (const { name, size } of files) post({ type: 'picture', name, size });
}

const floating = menus({ getEditor: () => editor, post });

// utils/aiDraft.js writingEnd and insertAiText: where the person's own text ends,
// in front of the blank line and `--` that open the signature.
function writingEnd(doc) {
  let end = null;
  let prev = null;
  doc.forEach((node, offset, index) => {
    if (end == null && index > 0 && node.textContent.trim() === '--') end = prev.node.childCount === 0 ? prev.offset : offset;
    prev = { node, offset };
  });
  return end ?? doc.content.size;
}
/** `at`: "caret", "end" of the person's own text, or "own", in its place. One undo step; the pictures in it stay. */
function insert(html, at) {
  const { doc } = editor.state;
  if (at === 'caret') return editor.chain().focus().insertContent(html).run();
  const end = writingEnd(doc);
  if (at === 'end') return editor.chain().insertContentAt(end, html).run();
  const pictures = [];
  doc.nodesBetween(0, end, node => { if (node.type.name === 'image') pictures.push(node); });
  const kept = pictures.map(node => (node.isInline ? { type: 'paragraph', content: [node.toJSON()] } : node.toJSON()));
  const steps = editor.chain();
  if (kept.length) steps.insertContentAt(end, kept);
  return steps.insertContentAt(end ? { from: 0, to: end } : 0, html).run();
}

const editor = new Editor({
  element: document.getElementById('page'),
  extensions: [
    ...editorExtensions(() => placeholder),
    SlashMenu.configure({ onChange: floating.onSlash, onKey: floating.onSlashKey }),
  ],
  content: '',
  editorProps: {
    attributes: attributes(),
    // ProseMirror cancels Escape, so the key would never reach the host's web
    // view. It does not call this while an input method is composing.
    handleKeyDown: (_view, event) => {
      if (event.key !== 'Escape') return false;
      if (floating.escape()) return true;
      post({ type: 'escape' });
      return true;
    },
    handleDrop: (view, event, _slice, moved) => {
      if (moved) return false;
      const files = Array.from(event.dataTransfer?.files || []);
      if (!files.length) return false;
      // Files that are not pictures are the host's to attach; here they are
      // only kept from navigating the web view away.
      event.preventDefault();
      const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.to;
      insertImageFiles(files.filter(isImageFile), at);
      return true;
    },
    handlePaste: (_view, event) => {
      const images = Array.from(event.clipboardData?.files || []).filter(isImageFile);
      if (!images.length) return false;
      insertImageFiles(images, editor.state.selection.to);
      return true;
    },
  },
});

/** The link the link command would edit: the one the caret or selection lies in. */
function currentLink() {
  const { from, to, empty } = editor.state.selection;
  const at = linkRangeAt(editor, from);
  return at && (empty || (from >= at.from && to <= at.to)) ? at : null;
}

const TOGGLES = ['bold', 'italic', 'underline', 'strike', 'code', 'codeBlock', 'blockquote', 'bulletList', 'orderedList'];

let lastState = '';
function postState() {
  const { from, to } = editor.state.selection;
  const link = currentLink();
  const state = {
    type: 'state',
    ...Object.fromEntries(TOGGLES.map(name => [name, editor.isActive(name)])),
    link: !!link,
    linkHref: link?.href ?? '',
    linkText: link?.text ?? '',
    selectionText: editor.state.doc.textBetween(from, to, ' '),
    canUndo: editor.can().undo(),
    canRedo: editor.can().redo(),
    spellcheck,
  };
  const json = JSON.stringify(state);
  if (json !== lastState) { lastState = json; post(state); }
}

// What the content needs, not what the view has: the editable fills the view so
// that a click or drop below the text reaches it.
let lastHeight = 0;
function postHeight() {
  const { dom } = editor.view;
  const last = dom.lastElementChild;
  if (!last) return;
  const height = Math.ceil(last.getBoundingClientRect().bottom - dom.getBoundingClientRect().top
    + parseFloat(getComputedStyle(last).marginBottom) + parseFloat(getComputedStyle(dom).paddingBottom));
  if (height !== lastHeight) { lastHeight = height; post({ type: 'height', height }); }
}

editor.on('transaction', () => { postState(); postHeight(); });
editor.on('update', () => { floating.closeCard(); post({ type: 'change' }); });
document.addEventListener('load', postHeight, true); // a picture got its size
window.addEventListener('resize', postHeight);

const chain = () => editor.chain().focus();
const commands = {
  bold: () => chain().toggleBold().run(),
  italic: () => chain().toggleItalic().run(),
  underline: () => chain().toggleUnderline().run(),
  strike: () => chain().toggleStrike().run(),
  code: () => chain().toggleCode().run(),
  codeBlock: () => chain().toggleCodeBlock().run(),
  blockquote: () => chain().toggleBlockquote().run(),
  bulletList: () => chain().toggleBulletList().run(),
  orderedList: () => chain().toggleOrderedList().run(),
  horizontalRule: () => chain().setHorizontalRule().run(),
  clearFormatting: () => chain().unsetAllMarks().clearNodes().run(),
  undo: () => chain().undo().run(),
  redo: () => chain().redo().run(),
  link({ text, href } = {}) {
    const { from, to } = editor.state.selection;
    const selected = editor.state.doc.textBetween(from, to, ' ');
    const target = currentLink()
      || (selected ? { from, to, text: selected } : { from: to, to, text: '' });
    const done = applyLink(editor, target, { text: text ?? target.text, href });
    editor.commands.focus();
    return done;
  },
  unlink: () => withLink(removeLink),
  removeLinkWithText: () => withLink(removeLinkWithText),
  image({ src, name = '' } = {}) {
    if (!/^data:image\//i.test(src || '')) return false;
    insertImages([{ src, name }]);
    return true;
  },
  insert: ({ html, at = 'caret' } = {}) => ['caret', 'end', 'own'].includes(at) && insert(String(html ?? ''), at),
  words(catalog = {}) { floating.setWords(catalog); return true; },
  // focus: false, where the keyboard belongs elsewhere: WebKit gives the page the window's keyboard with it.
  caretToBody: ({ focus = true } = {}) => (focus ? chain() : editor.chain())
    .setTextSelection(signatureCaretPos(editor.state.doc) ?? Selection.atStart(editor.state.doc).from).run(),
  placeholder({ text } = {}) {
    placeholder = String(text ?? '');
    editor.setOptions({ editorProps: { ...editor.options.editorProps, attributes: attributes() } });
    return true;
  },
  spellcheck({ on } = {}) {
    spellcheck = !!on;
    editor.setOptions({ editorProps: { ...editor.options.editorProps, attributes: attributes() } });
    // WebKit keeps a spelling mark on its text node: only new nodes drop it
    // (the measurement is written up in RichTextEditor.jsx).
    const { from, to } = editor.state.selection;
    editor.chain().setMeta('addToHistory', false)
      .setContent(padEmptyLines(editor.getHTML()), { emitUpdate: false })
      .setTextSelection({ from, to }).run();
    return true;
  },
};

function withLink(remove) {
  const link = currentLink();
  if (!link) return false;
  remove(editor, link);
  editor.commands.focus();
  return true;
}

const COLORS = { bg: '--bg', text: '--text', textMuted: '--text-muted', border: '--border', accent: '--accent', surfaceHover: '--surface-hover', danger: '--danger', font: '--font' };

window.editor = {
  set(html) {
    editor.chain().setMeta('addToHistory', false).setContent(String(html ?? ''), { emitUpdate: false })
      // A select-all would otherwise survive the new body, and the next key replace it.
      .command(({ tr }) => !!tr.setSelection(Selection.atEnd(tr.doc))).run();
  },
  get(id) {
    const html = restorePictures(editorHtml(editor));
    forgetPictures(); // the app names big pictures; the names end here
    post({ type: 'html', id, html });
  },
  run: (command, args) => (Object.hasOwn(commands, command) ? commands[command](args) : false),
  focus() { editor.commands.focus(); },
  theme(colors = {}) {
    const root = document.documentElement;
    if (colors.scheme) root.dataset.theme = colors.scheme;
    for (const [key, property] of Object.entries(COLORS)) if (colors[key]) root.style.setProperty(property, colors[key]);
    postHeight();
  },
};

post({ type: 'ready' });
postState();
postHeight();
