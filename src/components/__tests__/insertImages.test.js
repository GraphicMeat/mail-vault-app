// @vitest-environment jsdom
// Pictures just dropped or inserted: what is typed next goes under them, never over the last one.
import { describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { editorExtensions, insertImages } from '../RichTextEditor';

const images = ['a.png', 'b.png'].map(name => ({ src: 'data:image/png;base64,AAAA', name }));
const typeAfter = (content, pos, options) => {
  const editor = new Editor({ element: document.createElement('div'), extensions: editorExtensions(''), content });
  insertImages(editor, images, pos ?? null, options);
  // What a key press does: a node or gap selection gets its paragraph from the editor's own plugins.
  const { view } = editor;
  if (!view.someProp('handleTextInput', f => f(view, view.state.selection.from, view.state.selection.to, 'x'))) {
    if (view.state.selection.toJSON().type === 'gapcursor') editor.commands.insertContent({ type: 'paragraph', content: [{ type: 'text', text: 'x' }] });
    else view.dispatch(view.state.tr.replaceSelectionWith(view.state.schema.text('x'), false));
  }
  const text = editor.getText({ blockSeparator: '|' }); const count = editor.getHTML().split('<img').length - 1;
  editor.destroy();
  return { text, count };
};

describe('typing after pictures were put in', () => {
  it.each([
    ['an empty message', '<p></p>', 'x'],
    ['a message without a signature', '<p>hi</p>', 'hi||x'],
    ['a message with a signature', '<p></p><p>--</p><p>Ada</p>', 'x|--|Ada'],
  ])('keeps them in %s', (_name, content, text) => {
    const typed = typeAfter(content, content === '<p>hi</p>' ? 3 : 1);
    expect(typed.count).toBe(2);
    expect(typed.text.replace(/\|+/g, '|')).toContain(text.replace(/\|+/g, '|'));
  });

  it('adds no line to a signature', () => {
    const editor = new Editor({ element: document.createElement('div'), extensions: editorExtensions(''), content: '<p>Ada</p>' });
    insertImages(editor, images, 0, { ownLine: false });
    expect(editor.getHTML()).toMatch(/^<img[^>]+><img[^>]+><p>Ada<\/p>$/);
    editor.destroy();
    for (const [content, pos] of [['<p>Ada</p>', 0], ['<p>Ada</p>', 4], ['<p></p>', 1]]) expect(typeAfter(content, pos, { ownLine: false }).count).toBe(2);
  });
});
