// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { editorExtensions, editorHtml, padEmptyLines } from '../editorHtml';
import { swapSignature } from '../signatureCaret';
import { contentSignature, createBytesReceiver, createBytesSender, forgetPictures, HEAVY, keepPictures, missingPictures, pictureName,
  picturesIn, restoreData, restorePictures, shortenData, shortenPictures } from '../heavyData';

const photo = letter => `data:image/png;base64,${letter.repeat(HEAVY)}`;
const body = (src, words = 'hi') => `<p>${words}</p><img src="${src}" alt="p.png">`;
afterEach(forgetPictures);

describe('big pictures in the message text', () => {
  it('go by a short name and come back whole', () => {
    const html = body(photo('A')) + body('data:image/png;base64,AAAA') + body(photo('B')) + body(photo('A'));
    const short = shortenPictures(html);
    expect(short.length).toBeLessThan(500);
    expect(short).toContain('data:image/png;base64,AAAA');
    expect(shortenPictures(short)).toBe(short);
    expect(restorePictures(short)).toBe(html);
  });
  it('keep the name the daemon works out for the same bytes', () => {
    // Also in a_save_names_the_pictures_in_the_text_the_current_copy_holds (src-daemon).
    expect(pictureName(photo('A'))).toBe('mv-picture:65558-4f870064-2a7914d0');
  });
  it('are named only as pictures of this window', () => {
    const quoted = '<img src="mv-picture:1-2-3">';
    expect(restorePictures(quoted)).toBe(quoted);
    expect(missingPictures(quoted)).toEqual(['mv-picture:1-2-3']);
    for (const other of [`data:text/html;base64,${'A'.repeat(HEAVY)}`, `data:image/png;base64,${'<'.repeat(HEAVY)}`]) expect(pictureName(other)).toBe(other);
  });
  it('are named in every text of a snapshot, but not in the mail it answers', () => {
    const snapshot = { body: body(photo('A')), _baseline: { body: body(photo('A')) }, _draftContent: { payload: { html: body(photo('B')), text: 'x' } },
      _quotedHtml: body(photo('C')), _replyTo: { html: body(photo('C')) } };
    const short = shortenData(snapshot);
    expect(JSON.stringify([short.body, short._baseline, short._draftContent]).length).toBeLessThan(500);
    expect([short._quotedHtml, short._replyTo]).toEqual([snapshot._quotedHtml, snapshot._replyTo]);
    expect(restoreData(short)).toEqual(snapshot);
    const plain = { body: '<p>x</p>', attachments: [] };
    expect(shortenData(plain)).toBe(plain);
  });
  it('never leave compose without their bytes', () => {
    const short = shortenData({ body: body(photo('A')) });
    forgetPictures();
    expect(() => restoreData(short)).toThrow('compose.preparationUnavailable');
  });
  it('sign the same as a session an older version wrote whole', () => {
    const whole = { payload: { html: body(photo('A')) } };
    expect(contentSignature(whole)).toBe(contentSignature(shortenData(whole)));
  });
  it('cross to another window once', () => {
    const sender = createBytesSender(); const receiver = createBytesReceiver();
    const first = shortenData({ body: body(photo('A'), 'a') }); const second = shortenData({ body: body(photo('A'), 'ab') });
    const one = sender.pack(first); one.delivered(); const two = sender.pack(second);
    expect([Object.keys(one.bytes).length, Object.keys(two.bytes).length]).toEqual([1, 0]);
    forgetPictures(); // the other window has its own
    receiver.unpack(one.value, one.bytes);
    expect(restoreData(receiver.unpack(two.value, two.bytes)).body).toBe(body(photo('A'), 'ab'));
  });
  it('arrive with the state a window opens on', () => {
    const short = shortenData({ body: body(photo('A')) }); const found = picturesIn(short);
    forgetPictures(); keepPictures(found);
    expect(restoreData(short).body).toBe(body(photo('A')));
  });
  it('change place with the signature around them', () => {
    const logo = photo('L'); const block = shortenPictures(`<p></p><p>--</p>${body(logo, 'me')}`);
    expect(swapSignature(`<p>text</p>${block}`, block, '')).toBe('<p>text</p>');
  });
});

describe('the editor', () => {
  const editorWith = content => new Editor({ element: document.createElement('div'), extensions: editorExtensions(''), content });
  it('shows and copies the bytes, and writes the name', () => {
    const editor = editorWith(body(photo('A')) + '<p></p>');
    expect(editor.view.dom.querySelector('img').getAttribute('src')).toBe(photo('A'));
    const html = editorHtml(editor);
    expect(html.length).toBeLessThan(500);
    expect(restorePictures(html)).toBe(padEmptyLines(editor.getHTML()));
    editor.destroy();
  });
  it('writes a logo in an HTML signature by name too', () => {
    const editor = editorWith(`<p>x</p><div data-signature-html=""><table><tbody><tr><td><img src="${photo('S')}"></td></tr></tbody></table></div>`);
    const html = editorHtml(editor);
    expect(html).toContain('mv-picture:');
    expect(html.length).toBeLessThan(500);
    expect(restorePictures(html)).toBe(padEmptyLines(editor.getHTML()));
    editor.destroy();
  });
  it('writes everything else as TipTap does', () => {
    const editor = editorWith('<p>a <strong>b</strong> <a href="https://x.test">c</a></p><ul><li><p>d</p></li></ul><p><img src="data:image/png;base64,AAAA"></p><blockquote><p></p></blockquote>');
    expect(editorHtml(editor)).toBe(padEmptyLines(editor.getHTML()));
    editor.destroy();
  });
});
