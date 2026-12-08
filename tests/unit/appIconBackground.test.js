// Home screen icons sit on black: the enamel artwork is dark-edged, and on the old purple fill it
// was hard to see. Every opaque launcher image (iOS app icon sets, Android square launchers) must
// have a black corner, the pixel outside the artwork.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

/** RGB of pixel (0,0) of an 8-bit RGB or RGBA PNG. Row 0's first pixel is stored raw under every filter. */
function cornerPixel(path) {
  const png = readFileSync(path);
  let offset = 8;
  let colorType = null;
  const idat = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      expect(data[8], `${path} bit depth`).toBe(8);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    offset += 12 + length;
  }
  expect([2, 6], `${path} color type`).toContain(colorType);
  const raw = inflateSync(Buffer.concat(idat));
  return [raw[1], raw[2], raw[3]];
}

const APPLE = 'src-tauri-mobile/gen/apple/Assets.xcassets';
const appleSets = readdirSync(APPLE).filter((name) => name.endsWith('.appiconset'));
const applePngs = appleSets.flatMap((set) =>
  readdirSync(`${APPLE}/${set}`).filter((f) => f.endsWith('.png')).map((f) => `${APPLE}/${set}/${f}`));
const iosPngs = readdirSync('src-tauri/icons/ios').filter((f) => f.endsWith('.png')).map((f) => `src-tauri/icons/ios/${f}`);
const androidPngs = ['src-tauri/icons/android', 'src-tauri-mobile/gen/android/app/src/main/res'].flatMap((root) =>
  ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'].flatMap((dpi) =>
    readdirSync(`${root}/mipmap-${dpi}`)
      .filter((f) => /^ic_launcher(_[a-z]+)?\.png$/.test(f) && f !== 'ic_launcher_foreground.png' && !f.endsWith('_round.png'))
      .map((f) => `${root}/mipmap-${dpi}/${f}`)));

describe('launcher icon background', () => {
  it('covers every app icon set', () => {
    expect(appleSets).toEqual(expect.arrayContaining(['AppIcon.appiconset', 'AppIcon-Teal.appiconset', 'AppIcon-Stone.appiconset']));
    expect(androidPngs.length).toBeGreaterThanOrEqual(10 * 5);
  });

  it.each([...applePngs, ...iosPngs, ...androidPngs])('%s has a black corner', (path) => {
    expect(cornerPixel(path)).toEqual([0, 0, 0]);
  });

  it('paints the Android adaptive background black', () => {
    expect(readFileSync('src-tauri/icons/android/values/ic_launcher_background.xml', 'utf8')).toContain('#000000');
  });
});
