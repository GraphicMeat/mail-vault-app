// @vitest-environment jsdom
// Desktop's signature pictures on the phone (signatureHtml.js, SignaturePictures.jsx): a logo
// under the signature text, sized with a slider; after a resize the file is offered at 3x its
// shown size (desktop's ImageScaleDialog, `editor.image.*`), and compose sends the HTML.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

const { picturesOf, signatureHtml, signatureHtmlFor } = await import('../signatureHtml.js');
const { default: SignaturePictures, ScaleSheet } = await import('../SignaturePictures.jsx');
const { fieldsOf } = await import('../compose.js');
const { t } = await import('../i18n.js');

afterEach(cleanup);
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

describe('signature pictures', () => {
  it('reads data: pictures only, and builds the html from text and pictures', () => {
    const html = `<p>x</p><img src="${PNG}" width="40" height="20"><img src="https://t.test/p.gif"><img style="width: 30px" src='${PNG}'>`;
    expect(picturesOf(html)).toEqual([{ src: PNG, width: 40, height: 20 }, { src: PNG, width: 30, height: null }]);
    expect(signatureHtml('Ada <CEO>\nACME', [{ src: PNG, width: 40, height: 20 }]))
      .toBe(`<div>Ada &lt;CEO&gt;<br>ACME</div><div><img src="${PNG}" width="40" height="20" alt=""></div>`);
    expect(signatureHtml('Ada', [])).toBe('');
    expect(signatureHtmlFor({ signature: { enabled: true, html: `<img src="${PNG}">` } })).toBe(`<img src="${PNG}">`);
    expect(signatureHtmlFor({ signature: { enabled: false, html: `<img src="${PNG}">` } })).toBe('');
    expect(signatureHtmlFor({ signature: { enabled: true, html: '<b>no pictures</b>' } })).toBe('');
  });

  it('compose carries the signature html with its block', () => {
    const base = { to: [], cc: [], bcc: [], subject: '', text: 'x', attachments: [] };
    expect(fieldsOf(base)).not.toHaveProperty('signatureHtml');
    expect(fieldsOf({ ...base, signatureText: '-- \nAda', signatureHtml: '<img>' })).toMatchObject({ signatureText: '-- \nAda', signatureHtml: '<img>' });
  });

  it('lists the pictures with a size slider and remove, and adds one', () => {
    const onChange = vi.fn();
    render(<SignaturePictures pictures={[{ src: PNG, width: 40, height: 20 }]} onChange={onChange} />);
    expect(screen.getByRole('button', { name: t('editor.insertImage') })).toBeTruthy();
    const slider = screen.getByRole('slider', { name: t('export.social.size') });
    fireEvent.change(slider, { target: { value: '80' } });
    expect(onChange).toHaveBeenLastCalledWith([{ src: PNG, width: 80, height: 40 }], { resized: 0 });
    fireEvent.click(screen.getByRole('button', { name: t('common.remove') }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('offers the sharp file after a resize, like desktop', () => {
    const offer = {
      src: PNG, display: { width: 40, height: 20 },
      natural: { width: 1200, height: 600, bytes: 300 * 1024 },
      target: { width: 120, height: 60, bytes: 8 * 1024, src: 'data:image/png;base64,small' },
    };
    const onScale = vi.fn();
    const onKeep = vi.fn();
    render(<ScaleSheet offer={offer} onScale={onScale} onKeep={onKeep} />);
    expect(screen.getByRole('dialog', { name: t('editor.image.title') })).toBeTruthy();
    expect(screen.getByText(t('editor.image.now', { size: '1200 × 600', kb: 300 }))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('editor.image.scale', { target: '120 × 60' }) }));
    expect(onScale).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: t('editor.image.keep') }));
    expect(onKeep).toHaveBeenCalled();
  });
});
