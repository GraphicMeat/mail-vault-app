// Run with Node and ImageMagick 7. The full-bleed Blue catalog image is the master.
// Only the Settings thumbnails carry a mask. iOS masks the opaque catalog artwork.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { APP_ICON_NAMES } from '../src/utils/appIconOptions.js';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const catalog = 'src-tauri-mobile/gen/apple/Assets.xcassets';
const previews = 'src/mobile/ios-icons';
mkdirSync(previews, { recursive: true });
function magick(args, input) {
  return execFileSync('magick', args, { input, maxBuffer: 8 * 1024 * 1024 });
}
const raw = ['-size', '1024x1024', '-depth', '8', 'rgb:-'];
const blue = magick([catalog + '/AppIcon-Blue.appiconset/AppIcon-Blue-1024.png', '-depth', '8', 'rgb:-']);

// Sample the same unobstructed enamel patch on each existing color master.
function enamel(name) {
  const path = name === 'teal' ? 'mailvault-icon-teal-concept' :
    name === 'purple' ? 'mailvault-icon-purple' : 'icon-masters/' + name;
  return magick(['src/assets/' + path + '.png', '-alpha', 'off', '-crop', '48x48+376+796',
    '+repage', '-scale', '1x1!', '-depth', '8', 'rgb:-']);
}
const base = enamel('blue');
function tint(color) {
  const pixels = Buffer.from(blue);
  for (let i = 0; i < pixels.length; i += 3) {
    // Separate blue pigment from neutral reflections, warm paper and metal.
    const pigment = Math.max(0, blue[i+2] - blue[i]);
    if (!pigment) continue;
    const strength = pigment / (base[2] - base[0]);
    for (let c = 0; c < 3; c++) {
      const value = blue[i+c] + strength * (color[c] - base[c]);
      pixels[i+c] = Math.max(0, Math.min(255, Math.round(value)));
    }
  }
  return pixels;
}

for (const name of APP_ICON_NAMES) {
  const pixels = name === 'blue' ? blue : tint(enamel(name));
  const suffix = name === 'blue' ? '' : '-' + name[0].toUpperCase() + name.slice(1);
  const dir = catalog + '/AppIcon' + suffix + '.appiconset';
  const { images } = JSON.parse(readFileSync(dir + '/Contents.json', 'utf8'));
  for (const { filename, size, scale = '1x' } of images) {
    const width = parseFloat(size) * parseFloat(scale);
    magick([...raw, '-resize', String(width), '-strip', 'PNG24:' + dir + '/' + filename], pixels);
  }
  magick([...raw, '-resize', '192', '(', '-size', '768x768', 'xc:black', '-fill', 'white',
    '-draw', 'roundrectangle 0,0 767,767 174,174', '-resize', '192', '-alpha', 'off', ')',
    '-compose', 'CopyOpacity', '-composite', '-strip', 'PNG32:' + previews + '/' + name + '.png'], pixels);
}
