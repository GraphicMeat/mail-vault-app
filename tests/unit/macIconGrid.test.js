// macOS 26+ puts any bundle icon that leaves Apple's grid (824px tile centred in
// 1024px) on a black plate, so the DMG and Finder stop matching the Dock.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

function icnsEntry(file, type) {
  for (let at = 8; at < file.length; at += file.readUInt32BE(at + 4)) {
    if (file.toString('latin1', at, at + 4) === type) return file.subarray(at + 8, at + file.readUInt32BE(at + 4));
  }
  throw new Error(`no ${type} entry`);
}

/** Bounding box [left, top, right, bottom] of the visible pixels of an 8-bit RGBA PNG. */
function visibleBox(png) {
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  expect([png[24], png[25], png[28]]).toEqual([8, 6, 0]); // 8-bit, RGBA, not interlaced
  const idat = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const data = inflateSync(Buffer.concat(idat)), stride = width * 4;
  let above = new Uint8Array(stride);
  const box = [width, height, 0, 0];
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1), filter = data[start], row = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i < 4 ? 0 : row[i - 4], b = above[i], c = i < 4 ? 0 : above[i - 4];
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      row[i] = data[start + 1 + i] + [0, a, b, (a + b) >> 1, paeth][filter];
      if (i % 4 === 3 && row[i] > 0) {
        const x = (i - 3) / 4;
        box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y);
        box[2] = Math.max(box[2], x + 1); box[3] = Math.max(box[3], y + 1);
      }
    }
    above = row;
  }
  return box;
}

describe('macOS bundle icon', () => {
  it('fills the 824px tile macOS shows without a plate', () => {
    const icns = readFileSync(new URL('../../src-tauri/icons/icon.icns', import.meta.url));
    const box = visibleBox(icnsEntry(icns, 'ic10'));
    [100, 100, 924, 924].forEach((edge, i) => expect(Math.abs(box[i] - edge), `edge ${i} of ${box}`).toBeLessThanOrEqual(2));
  });
});
