// @vitest-environment jsdom
// Desktop's rich text toolbar (RichTextEditor.jsx) on the phone's plain compose: bold, italic,
// bulleted and numbered lists and links written as light marks (`applyMark`); the message then goes
// out `formatted` and the engine adds an HTML part from the marks (core compose_markup.rs).
import { describe, it, expect } from 'vitest';
import { applyMark, fieldsOf } from '../compose.js';

describe('compose marks', () => {
  it('wraps the selection in bold or italic, or drops the marks at the caret', () => {
    expect(applyMark('say hi now', 4, 6, 'bold')).toEqual({ text: 'say **hi** now', start: 6, end: 8 });
    expect(applyMark('say hi now', 4, 6, 'italic')).toEqual({ text: 'say _hi_ now', start: 5, end: 7 });
    expect(applyMark('ab', 1, 1, 'bold')).toEqual({ text: 'a****b', start: 3, end: 3 });
  });

  it('turns the selected lines into a list, and back', () => {
    expect(applyMark('one\ntwo', 0, 7, 'bullets').text).toBe('- one\n- two');
    expect(applyMark('- one\n- two', 0, 11, 'bullets').text).toBe('one\ntwo');
    expect(applyMark('x\none\ntwo', 3, 4, 'numbers').text).toBe('x\n1. one\ntwo');
    expect(applyMark('one\ntwo', 0, 7, 'numbers').text).toBe('1. one\n2. two');
  });

  it('makes a link of the selection, or of the address itself', () => {
    expect(applyMark('see site', 4, 8, 'link', 'https://ex.test').text).toBe('see [site](https://ex.test)');
    expect(applyMark('see ', 4, 4, 'link', 'https://ex.test').text).toBe('see [https://ex.test](https://ex.test)');
  });

  it('a formatted message says so when it is sent', () => {
    const base = { to: { entries: ['a@x.test'] }, cc: { entries: [] }, bcc: { entries: [] }, subject: '', text: '**a**', attachments: [] };
    expect(fieldsOf({ ...base, to: ['a@x.test'], cc: [], bcc: [] }).formatted).toBeUndefined();
    expect(fieldsOf({ ...base, to: ['a@x.test'], cc: [], bcc: [], formatted: true }).formatted).toBe(true);
  });
});
