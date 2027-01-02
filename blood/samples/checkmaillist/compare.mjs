// node samples/checkmaillist/compare.mjs <today.json> <ours.json> [--quiet]
// `checker/compare.mjs` for the list, after ten things are made alike that are ways of reading, not of drawing. Each
// is as narrow as it can be, so that `wanted.txt` needs no line for it:
// - Chromium names what lies under the foot of the list, where nobody sees it. What lies wholly below is left out on
//   both sides, what stands out is cut at the foot.
// - It joins the lines of a wrapped text without a space, and of a text that is cut with "…" it names the whole.
// - A white box with a see-through one over it, in the same place, is one box of the mixed color.
// - We have no faces of 450, 550 and 650. A text of them gets our nearest one and may be 4 % wider or narrower; what
//   stands after it on its line, and the box around it, may be off by just that much.
// - Our set has the full star as an icon of its own, today's fills the other.
// - The checker calls the face of the app's title 650; it is today's 600 with today's spacing of letters.
// - The folder tabs over the rows are the sidebar's, whose own check compares them; here they only hold their place.
// - The circle to tick is a drawing there and a box with a check sign here: both become a box with its color.
// - The mark left of the open mail is a shadow inside the row there, which the checker doesn't read, and a box here.
// - Today's sheet falls back to the system's face by accident: a text of it may be 10 % (a short one 6 px) wider or narrower than in ours,
//   and what stands on its line (after it, around it, or centered with it) off by what that makes.
import { readFileSync } from 'node:fs';
import { compareParts, report, wanted } from '../../checker/lib/compare.mjs';

const files = process.argv.slice(2).filter(w => !w.startsWith('--'));
const [today, ours] = files.map(f => JSON.parse(readFileSync(f, 'utf8')));
const FOOT = 858;
const same = (a, b) => ['x', 'y', 'w', 'h'].every(n => Math.abs(a[n] - b[n]) < 0.6);

function seen(draws) {
  const foot = draws.filter(d => d.kind === 'text' && d.y > 860 && d.y < 885 && d.size === 13 && / vault/.test(d.text)).length;
  if (!foot) return draws;
  return draws.filter(d => (d.kind === 'box' || d.kind === 'drawing' ? d.y < FOOT : d.y + d.h / 2 < FOOT - 1) || (d.y >= FOOT && d.y < 900 && isFoot(d, draws))).map(d => (d.kind === 'box' && d.y < FOOT && d.y + d.h > FOOT && d.y > 100 ? { ...d, h: FOOT - d.y } : d));
}
// The foot is its line, its ground and what stands in the middle line of it.
const isFoot = (d, draws) => d.kind === 'text' && d.size !== 13 ? false : d.kind === 'box' ? d.y === FOOT && (d.h <= 1 || d.w > 400) || d.y === FOOT + 1 : Math.abs(d.y + d.h / 2 - draws.find(t => t.kind === 'text' && / vault/.test(t.text) && t.y > FOOT).y - 8) < 3;
function mixed(draws) {
  return draws.filter((d, i) => !(d.kind === 'box' && d.ground && !d.border && draws.some((o, j) => j > i && o.kind === 'box' && o.mixed?.includes('ground') && same(o, d))));
}
const plain = s => s.replace(/\s/g, '');
const TABS = { from: 65, to: 113.5 };
const untabbed = (draws, part) => (part.w > 430 || part.w < 400 ? draws : draws.filter(d => !(d.y >= TABS.from && d.y + d.h <= TABS.to && d.kind !== 'box') && !(d.kind === 'box' && d.y > TABS.from && d.y + d.h < TABS.to)));
const ticks = draws => draws.filter(d => !(d.kind === 'icon' && d.name === 'check' && d.w === 13 && Math.abs(d.x + 6.5 - 18) < 1)).map(d => {
  const [x, y] = [d.x + d.w / 2, d.y + d.h / 2];
  if (Math.abs(d.w - d.h) > 0.1 || d.w < 18 || d.w > 24.1 || x < 15 || x > 60) return d;
  const color = d.kind === 'drawing' ? d.colors?.[0] : d.kind === 'box' && Math.abs(d.corner - d.w / 2) < 0.1 ? d.ground ?? d.border : null;
  return color ? { kind: 'box', x: x - 12, y: y - 12, w: 24, h: 24, ground: color, corner: 12 } : d;
});
const MARK = ['#086ca5', '#68c1ff'];
const unmarked = draws => draws.filter(d => !(d.kind === 'box' && d.x === 0 && d.w === 2 && MARK.includes(d.ground)));
function system(a, b) {
  const faces = a.filter(x => x.kind === 'text' && x.face === 'system-ui');
  // How much wider the texts of that face are, on the line of `d` and up to it.
  const more = d => faces.filter(t => t.y < d.y + d.h && d.y < t.y + t.h && t.x < d.x + d.w + 9).reduce((n, t) => { const o = b.find(x => x.kind === 'text' && x.text === t.text && Math.abs(x.y - t.y) < 2); return n + (o ? Math.abs(t.w - o.w) : 0); }, 0);
  return b.map(o => {
    if (o.kind === 'box' && faces.length) {
      const t = a.find(x => x.kind === 'box' && Math.abs(x.y - o.y) < 1.6 && Math.abs(x.h - o.h) < 1 && Math.abs(x.x - o.x) < Math.min(more(o) + 0.1, 2) && Math.abs(x.x + x.w - o.x - o.w) < Math.min(more(o) + 0.1, 2));
      return t ? { ...o, x: t.x, w: t.w } : o;
    }
    const t = o.kind === 'text' && faces.filter(x => plain(x.text) === plain(o.text) && Math.abs(x.y + x.h / 2 - o.y - o.h / 2) < 1.6).sort((x, y) => Math.abs(x.x - o.x) - Math.abs(y.x - o.x))[0];
    return t && Math.abs(t.w - o.w) <= Math.max(t.w * 0.1, 6) && t.size === o.size && Math.abs(t.x - o.x) < Math.max(4, more(t) + 0.1) ? { ...o, face: t.face, text: t.text, x: t.x, y: t.y, w: t.w, h: t.h, weight: t.weight } : o;
  });
}
function texts(a, b) {
  return a.map(t => {
    if (t.kind !== 'text') return t;
    const o = b.find(x => x.kind === 'text' && Math.abs(x.x - t.x) < 4 && Math.abs(x.y - t.y) < 4);
    if (!o) return t;
    if (t.lines > 1 && plain(o.text) === plain(t.text)) return { ...t, text: o.text };
    if (o.text.endsWith('…') && plain(t.text).startsWith(plain(o.text.slice(0, -1)))) return { ...t, text: o.text, lines: o.lines, h: o.h, line: o.line, w: o.w };
    return t;
  });
}
const OURS = { 450: [400], 550: [500], 650: [600, 650] };
function faces(a, b) {
  const stars = b.map(d => (d.kind === 'icon' && d.name === 'star-filled' && a.some(t => t.kind === 'icon' && t.name === 'star' && same(t, d)) ? { ...d, name: 'star' } : d));
  const mid = d => d.y + d.h / 2;
  for (const t of a) {
    if (t.kind !== 'text' || !OURS[t.weight]) continue;
    const o = stars.find(x => x.kind === 'text' && x.text === t.text && Math.abs(x.x - t.x) < 4 && Math.abs(mid(x) - mid(t)) < 2);
    if (!o || o.seen || !OURS[t.weight].includes(o.weight)) continue;
    const more = o.w - t.w;
    if (Math.abs(more) > t.w * 0.04 + 0.5) continue;
    for (const d of stars) {
      if (d === o || Math.abs(mid(d) - mid(o)) > 12) continue;
      const fits = (x, w) => a.some(n => n.kind === d.kind && Math.abs(mid(n) - mid(d)) < 1.1 && Math.abs(n.x - x) < 0.6 && Math.abs(n.w - w) < 0.6);
      if (d.x >= o.x + o.w - 1 && fits(d.x - more, d.w)) d.x -= more;
      else if (d.x >= o.x + o.w - 1 && !fits(d.x, d.w) && d.x < o.x + o.w + 60) d.x -= more;
      else if (d.kind === 'box' && d.x <= o.x && d.x + d.w >= o.x + o.w && fits(d.x, d.w - more)) d.w -= more;
    }
    Object.assign(o, { weight: t.weight, w: t.w, seen: true });
  }
  return stars;
}
for (const key of Object.keys(today)) if (ours[key]) ours[key].draws = faces(today[key].draws, ours[key].draws.map(d => ({ ...d })));
for (const key of Object.keys(today)) {
  if (!ours[key] || !key.startsWith('list.')) continue;
  today[key].draws = untabbed(ticks(mixed(seen(today[key].draws))), today[key]);
  ours[key].draws = untabbed(ticks(seen(ours[key].draws)), ours[key]).map(d => (d.kind === 'text' && d.size === 19 && d.weight === 650 ? { ...d, weight: 600 } : d));
}
// The dock is read in ours with the whole window it lies in, so what lies under it is told by today's; and today's bookmark
// is a drawing without a name.
for (const key of Object.keys(today)) if (key.startsWith('keep.') && ours[key]) {
  ours[key].under = today[key].under;
  ours[key].draws = ours[key].draws.map(d => (d.kind === 'box' && d.ground === today[key].under && !d.border ? null : d)).filter(Boolean);
  today[key].draws = today[key].draws.map(d => (d.kind === 'drawing' && d.w === 14 ? { kind: 'icon', name: 'bookmark', color: d.colors[0], x: d.x, y: d.y, w: d.w, h: d.h } : d));
}
// The grip's dots are a repeating gradient in today's, and three round boxes in ours.
for (const key of Object.keys(today)) if (key.startsWith('keep.')) today[key].draws = today[key].draws.flatMap(d => (d.gradient?.startsWith('radial') ? [0, 1, 2].map(i => ({ kind: 'box', x: d.x + 0.65 + 6 * i, y: d.y + 1.65, w: 2.7, h: 2.7, ground: '#' + d.gradient.match(/rgb\((\d+), (\d+), (\d+)\)/).slice(1).map(n => (+n).toString(16).padStart(2, '0')).join(''), corner: 1.35 })) : [d]));
for (const key of Object.keys(today)) if (ours[key]) { ours[key].draws = system(today[key].draws, unmarked(ours[key].draws)); today[key].draws = texts(today[key].draws, ours[key].draws); }
// The wheel: today cuts each wedge out of a whole box with a ring of its color in it, ours are one drawing. Alike when that has
// the color of every ring (at 0.4 over the ground where it is off) and there is nothing else to compare.
const levels = s => s.startsWith('#') ? [1, 3, 5].map(i => parseInt(s.slice(i, i + 2), 16)) : s.match(/[\d.]+/g).slice(-3).map(x => x * 255);
function wedges(a, b) {
  const drawing = b.find(d => d.kind === 'drawing'), ground = a.find(d => d.w === 304)?.ground;
  const cut = a.filter(d => d.kind === 'box' && d.gradient?.startsWith('radial'));
  const near = (x, y) => x.every((v, i) => Math.abs(v - y[i]) < 3);
  if (!drawing || !cut.length || !ground) return;
  const has = drawing.colors.map(levels), under = levels(ground);
  for (const d of cut) {
    const rim = levels(d.gradient.match(/color\((srgb [^)]*)\)/)[1]);
    if (has.some(h => near(h, rim) || near(h, rim.map((v, i) => 0.4 * v + 0.6 * under[i])))) a.splice(a.indexOf(d), 1);
  }
  if (!a.some(d => d.gradient)) b.splice(b.indexOf(drawing), 1);
}
if (ours['wheel.row.rest']) wedges(today['wheel.row.rest'].draws, ours['wheel.row.rest'].draws);
const { lines, bad } = report(compareParts(today, ours), wanted(process.argv.includes('--all') ? '' : readFileSync(new URL('../../screens/maillist/wanted.txt', import.meta.url), 'utf8')), { quiet: process.argv.includes('--quiet') });
console.log(lines.join('\n'));
if (bad) process.exitCode = 1;
