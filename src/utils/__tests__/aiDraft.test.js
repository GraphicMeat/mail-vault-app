// @vitest-environment jsdom
// Real TipTap with the composer's own extensions: positions and undo are what is under test.
import { describe, it, expect, afterEach } from 'vitest';
import { Editor } from '@tiptap/core';
import { editorExtensions } from '../editorHtml';
import { insertAiText, writtenText } from '../aiDraft';

const SIG = '<p></p><p>--</p><p>Rokas</p>';
const PIC = '<img src="data:image/png;base64,AAAA">';
let editor = null;
const open = (html) => { editor = new Editor({ extensions: editorExtensions(''), content: html }); return editor; };
afterEach(() => { editor?.destroy(); editor = null; });

describe('writtenText', () => {
  it('is the text above the signature', () => {
    expect(writtenText(open(`<p>Hello</p><p>there</p>${SIG}`))).toBe('Hello\nthere');
    expect(writtenText(open(SIG))).toBe('');
    expect(writtenText(open('<p>Hello</p>'))).toBe('Hello');
  });
});

describe('insertAiText', () => {
  it('rewrites only the written text: signature and pictures stay', () => {
    const e = open(`<p>Long text</p><p>${PIC}</p>${SIG}`);
    insertAiText(e, 'Short', { rewrite: true });
    const html = e.getHTML();
    expect(html).toContain('<p>Short</p>');
    expect(html).not.toContain('Long text');
    expect(html.match(/<img/g)).toHaveLength(1);
    expect(html.indexOf('Short')).toBeLessThan(html.indexOf('<img'));
    expect(html.indexOf('<img')).toBeLessThan(html.indexOf('--'));
    expect(html).toContain('<p>Rokas</p>');
  });

  it('adds a summary under what is written, above the signature', () => {
    const e = open(`<p>My answer</p>${SIG}`);
    insertAiText(e, 'Sum\n- one');
    const { doc } = e.state;
    expect(Array.from({ length: doc.childCount }, (_, i) => doc.child(i).textContent))
      .toEqual(['My answer', 'Sum', '- one', '', '--', 'Rokas']);
  });

  it('works on an empty reply and without a signature', () => {
    const e = open(SIG);
    insertAiText(e, 'Reply');
    expect(e.getText()).toMatch(/^Reply\s+--\s+Rokas$/);
    e.destroy();
    const plain = open('<p>Old</p>');
    insertAiText(plain, 'New', { rewrite: true });
    expect(plain.getText().trim()).toBe('New');
  });

  it('is undone in one step', () => {
    const e = open(`<p>Long text</p><p>${PIC}</p>${SIG}`);
    const before = e.getHTML();
    insertAiText(e, 'Short', { rewrite: true });
    e.commands.undo();
    expect(e.getHTML()).toBe(before);
  });
});
