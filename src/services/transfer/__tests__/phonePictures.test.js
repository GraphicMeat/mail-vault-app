import { expect, it, vi } from 'vitest';
import { PICTURES_BYTES, pictureFitter } from '../phonePictures';

const picture = (bytes, letter = 'A') => `data:image/png;base64,${letter.repeat(Math.ceil(bytes / 3) * 4)}`;
const small = 'data:image/png;base64,c21hbGw=';

it('leaves pictures that are small together as they are', async () => {
  const draw = vi.fn();
  const html = `<p>Me</p><img src="${picture(3000)}">`;
  const fit = await pictureFitter([html, html, picture(3000, 'B'), undefined], draw);
  expect(fit(html)).toBe(html);
  expect(draw).not.toHaveBeenCalled();
});

it('redraws the big ones to their share, once each, and keeps the size a signature shows them at', async () => {
  const big = picture(50_000);
  const icon = picture(300, 'C');
  const draw = vi.fn(async () => ({ url: small, width: 640 }));
  const html = `<p>Me</p><img alt="logo" src="${big}"><img width="40" src="${big}"><img style="width: 9px" src="${big}"><img src="${icon}"><b>bye</b>`;
  const fit = await pictureFitter([html, big, icon], draw);
  expect(draw.mock.calls).toEqual([[big, PICTURES_BYTES / 2]]);
  expect(fit(html)).toBe(`<p>Me</p><img width="640" alt="logo" src="${small}"><img width="40" src="${small}"><img style="width: 9px" src="${small}"><img src="${icon}"><b>bye</b>`);
  expect(fit(big)).toBe(small);
  expect(fit(null)).toBe(null);
});

it('keeps a picture that cannot be redrawn', async () => {
  const big = picture(50_000);
  const fit = await pictureFitter([big], async () => { throw new Error('not decodable'); });
  expect(fit(big)).toBe(big);
});
