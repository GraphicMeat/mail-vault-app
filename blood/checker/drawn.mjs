// node checker/drawn.mjs <picture.png> <rrggbb> <share>: is at least this share of the picture (0 to 1) that color, and is
// anything drawn on it? For a picture of the whole screen with our window in it. Screens bend colors a little.
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const [file, color, share] = process.argv.slice(2), png = readFileSync(file), chunks = [];
for (let at = 8; at < png.length;) { const n = png.readUInt32BE(at), kind = png.toString('latin1', at + 4, at + 8); chunks.push([kind, png.subarray(at + 8, at + 8 + n)]); at += n + 12; }
const head = chunks[0][1], [w, h, depth, type] = [head.readUInt32BE(0), head.readUInt32BE(4), head[8], head[9]];
if (![2, 6].includes(type) || ![8, 16].includes(depth) || head[12]) throw new Error(`a picture of kind ${type}/${depth} isn't read here`);
const step = (type === 6 ? 4 : 3) * depth / 8, line = w * step, raw = inflateSync(Buffer.concat(chunks.filter(([k]) => k === 'IDAT').map(([, b]) => b)));
const want = [0, 2, 4].map(i => parseInt(color.slice(i, i + 2), 16));
let above = Buffer.alloc(line), like = 0; const seen = new Set();
for (let y = 0; y < h; y++) {
  const how = raw[y * (line + 1)], row = Buffer.from(raw.subarray(y * (line + 1) + 1, (y + 1) * (line + 1)));
  for (let i = 0; i < line; i++) {
    const a = i >= step ? row[i - step] : 0, b = above[i], c = i >= step ? above[i - step] : 0, p = a + b - c;
    const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
    row[i] += [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][how];
  }
  for (let x = 0; x < w; x++) {
    const rgb = [0, 1, 2].map(i => row[x * step + i * depth / 8]);
    if (rgb.every((v, i) => Math.abs(v - want[i]) <= 8)) like++;
    if (seen.size < 500) seen.add(rgb.join());
  }
  above = row;
}
const part = like / w / h, ok = part >= Number(share) && seen.size > 50;
console.log(`${ok ? 'ok ' : 'BAD'} ${file}: ${(part * 100).toFixed(1)}% is #${color}, ${seen.size} colors`);
if (!ok) process.exitCode = 1;
