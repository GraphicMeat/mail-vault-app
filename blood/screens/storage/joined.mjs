// node screens/storage/joined.mjs in.json out.json
// Two things the checker stumbles over, put right on both sides before comparing:
// - Today's reader loses the space where a browser breaks a line ("put" + "between" = "putbetween"): texts go without spaces.
// - Blood draws a ground and its border as two boxes; the checker joins them, but then looks up what lies below by the
//   place in the list before joining. Joined here, both lists are the same.
// - Our spinner is a drawing of its own, today's the icon "loader": a square one in one color is compared as that icon, by
//   place, size and color. And one icon has two names.
// - The checker has no names yet for the faces with figures of one width and for the one-width face: they get today's.
// - One line that the browser keeps in several texts, each beginning where the last one ends or a space after it, is one text on both sides.
// - What can't be alike word by word stands in left-out.txt: `key | the text it begins with, or =the whole text | why`. Those texts go out on
//   both sides, and nothing else with them.
import { readFileSync, writeFileSync } from 'node:fs';
const out = readFileSync(new URL('left-out.txt', import.meta.url), 'utf8').split('\n').filter(l => l && !l.startsWith('#')).map(l => l.split('|').map(s => s.trim()));
const left = (key, text) => out.some(([k, t]) => (k === key || (k.endsWith('*') && key.startsWith(k.slice(0, -1)))) && (t[0] === '=' ? text === t.slice(1).replace(/\s/g, '') : text.startsWith(t.replace(/\s/g, ''))));
const [from, to] = process.argv.slice(2);
const FACES = { 'face 23': ['Instrument Sans', 400], 'face 24': ['Instrument Sans', 500], 'face 25': ['Instrument Sans', 600], 'face 26': ['Instrument Sans', 700], 'face 27': ['Instrument Sans', 600], 'face 28': ['JetBrains Mono', 400] };
const all = JSON.parse(readFileSync(from, 'utf8')), near = (a, b) => ['x', 'y', 'w', 'h'].every(n => Math.abs(a[n] - b[n]) < 0.5) && Math.abs((a.corner || 0) - (b.corner || 0)) < 0.5;
for (const [key, part] of Object.entries(all)) {
  const kept = [];
  for (const d of part.draws || []) {
    if (FACES[d.face]) [d.face, d.weight] = FACES[d.face];
    if (d.text !== undefined) { d.text = d.text.replace(/\s/g, ''); if (left(key, d.text)) continue; }
    if (d.text !== undefined && d.lines === 1) {
      const before = kept.find(o => o.text !== undefined && o.lines === 1 && ['y', 'size', 'weight', 'color', 'face'].every(n => o[n] === d[n]) && d.x - o.x - o.w > -0.1 && d.x - o.x - o.w < o.size / 4);
      if (before) { before.text += d.text; before.w = d.x + d.w - before.x; continue; }
    }
    if (d.kind === 'drawing' && d.colors?.length === 1 && d.w === d.h && d.w <= 24) { Object.assign(d, { kind: 'icon', name: 'loader', color: d.colors[0] }); delete d.colors; }
    if (d.name === 'xcircle') d.name = 'x-circle';
    const under = d.kind === 'box' && d.border && !d.ground ? kept.find(o => o.kind === 'box' && o.ground && !o.border && near(o, d)) : undefined;
    if (under) Object.assign(under, { ...d, ...under }); else kept.push(d);
  }
  part.draws = kept;
}
writeFileSync(to, JSON.stringify(all));
