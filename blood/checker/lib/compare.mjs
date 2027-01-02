// Two readings against each other. Every function gives [{ key, what, text }] for what differs, [] when alike.
import { readFileSync } from 'node:fs';

/** How far apart two numbers may be, in points; words and type may not differ at all. `line` is for the width of
 *  lines and borders, where a whole point would be twice as wide; `motion` is a share of the way. `color` counts
 *  steps of 255. `mixed` is for colors worked out from see-through ones: Chromium's own pixels are up to two steps
 *  off there, as it rounds on the way, so an exact match would say nothing. */
export const LIMITS = JSON.parse(readFileSync(new URL('../limits.json', import.meta.url), 'utf8'));

const THIN = 3;
const SIDES = { x: 'place', y: 'place', w: 'size', h: 'size', corner: 'size', border_width: 'line' };
const EXACT = { box: ['shadow', 'gradient'], icon: ['name'], drawing: [], picture: [], text: ['text', 'face', 'weight', 'size', 'lines', 'underline'] };
const COLORS = ['ground', 'border', 'color', 'colors'];
// Blood has fewer roles than the web. One it can't say is not compared.
const ROLES = { button: ['button'], switch: ['switch'], checkbox: ['switch'], textbox: ['textbox'], combobox: ['textbox', 'button'], dialog: ['dialog'], alertdialog: ['dialog'] };
const limitOf = (name, a) => LIMITS[(name === 'w' || name === 'h') && a.kind === 'box' && a[name] <= THIN ? 'line' : SIDES[name]];
const off = n => Math.round(n * 100) / 100;

const steps = (a, b) => Math.max(...[1, 3, 5].map(i => Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16))));
function sameColor(a, b, limit) {
  const [all, other] = [a, b].map(c => (c === undefined ? [] : [c].flat()));
  return all.length === other.length && all.every((c, i) => steps(c, other[i]) <= limit);
}

const called = d => (d.kind === 'text' ? `text "${d.text.slice(0, 30)}"` : d.kind === 'icon' ? `icon ${d.name}` : `${d.kind} ${Math.round(d.w)}x${Math.round(d.h)} at ${Math.round(d.x)},${Math.round(d.y)}`);
// Of things in nearly the same place, the one that looks alike is meant.
const apart = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.w - b.w) + Math.abs(a.h - b.h)
  + (a.kind === 'text' && a.text !== b.text ? 1e4 : 0) + (a.kind === 'icon' && a.name !== b.name ? 50 : 0) + ['ground', 'border', 'color'].filter(n => a[n] !== b[n]).length * 3;

// A ground and, in the same place, a border: two nodes in Blood, one box here.
function joined(draws) {
  const out = [];
  for (const d of draws) {
    const same = d.kind !== 'box' || !d.border || d.ground ? -1 : out.findIndex(o => o.kind === 'box' && o.ground && !o.border && ['x', 'y', 'w', 'h'].every(n => Math.abs(o[n] - d[n]) < 0.5) && Math.abs((o.corner || 0) - (d.corner || 0)) < 0.5);
    if (same < 0) out.push(d); else out[same] = { ...d, ...out[same] };
  }
  return out;
}

// Blood has no underlined type: a thin box under the words, as wide and in their color, is the same.
function underlined(today, ours) {
  return ours.reduce((list, d) => {
    if (d.kind !== 'text' || d.underline || !today.some(t => t.underline && t.text === d.text)) return list;
    const line = list.find(b => b.kind === 'box' && b.h <= 2 && b.ground === d.color && Math.abs(b.x - d.x) <= 1 && Math.abs(b.w - d.w) <= 1 && b.y > d.y && b.y < d.y + d.h + 3);
    return line ? list.filter(b => b !== line).map(b => (b === d ? { ...d, underline: true } : b)) : list;
  }, ours);
}

// A ground in the color it lies on can't be seen, so neither side has to draw it.
const visible = ({ draws, under }) => joined(draws).map((d, i) => {
  if (d.kind !== 'box' || !d.ground) return d;
  const below = draws.slice(0, i).findLast(u => u.kind === 'box' && u.ground && u.x <= d.x && u.y <= d.y && u.x + u.w >= d.x + d.w && u.y + u.h >= d.y + d.h);
  return (below ? below.ground : under) === d.ground ? { ...d, ground: undefined } : d;
}).filter(d => d.kind !== 'box' || d.ground || d.border || d.shadow || d.gradient);

/** Each drawn thing with its nearest of the same kind, the closest pairs first. */
function pairs(today, ours) {
  const all = today.flatMap((a, i) => ours.flatMap((b, j) => (a.kind === b.kind ? [{ i, j, far: apart(a, b) }] : []))).sort((p, q) => p.far - q.far);
  const left = new Set(today.keys()), right = new Set(ours.keys()), out = [];
  for (const { i, j } of all) if (left.has(i) && right.has(j)) { left.delete(i); right.delete(j); out.push([today[i], ours[j]]); }
  return { out, missing: [...left].map(i => today[i]), extra: [...right].map(j => ours[j]) };
}

export function comparePart(key, today, ours) {
  const found = [], bad = (what, text) => found.push({ key, what, text });
  if (!today) return [{ key, what: 'extra', text: 'only on our side' }];
  if (!ours) return [{ key, what: 'missing', text: 'only on today\'s side' }];
  const near = (who, name, a, b, limit) => { if (Math.abs((a || 0) - (b || 0)) > limit + 1e-9) bad(name, `${who} ${name}: today ${a ?? 'none'}, ours ${b ?? 'none'} (${off((b || 0) - (a || 0))}, allowed ${limit})`); };
  for (const name of ['w', 'h']) near('part', name, today[name], ours[name], LIMITS.size);
  if (ROLES[today.role] && ours.role !== today.role && !ROLES[today.role].includes(ours.role)) bad('role', `part role: today ${today.role}, ours ${ours.role || 'none'}`);
  if (!sameColor(today.under, ours.under, LIMITS.mixed)) bad('under', `part under: today it lies on ${today.under}, ours on ${ours.under}`);
  const { out, missing, extra } = pairs(visible(today), underlined(today.draws, visible(ours)));
  for (const [a, b] of out) {
    for (const name of Object.keys(SIDES)) {
      if (typeof a[name] === 'string' || typeof b[name] === 'string') { if (a[name] !== b[name]) bad(name, `${called(a)} ${name}: today ${a[name] ?? 'none'}, ours ${b[name] ?? 'none'}`); } else near(called(a), name, a[name], b[name], limitOf(name, a));
    }
    for (const name of COLORS) if (!sameColor(a[name], b[name], a.mixed?.includes(name) ? LIMITS.mixed : LIMITS.color)) bad(name, `${called(a)} ${name}: today ${a[name] ?? 'none'}, ours ${b[name] ?? 'none'}`);
    for (const name of EXACT[a.kind]) if (`${a[name] ?? 'none'}` !== `${b[name] ?? 'none'}`) bad(name, `${called(a)} ${name}: today ${a[name] ?? 'none'}, ours ${b[name] ?? 'none'}`);
    // With one line, its height shows only as the place of the words, which is compared above.
    if (a.kind === 'text' && a.lines > 1 && a.line !== b.line) bad('line', `${called(a)} line: today ${a.line}, ours ${b.line}`);
  }
  for (const d of missing) bad('missing', `${called(d)}: not drawn by us${d.ground || d.color ? `, ${d.ground || d.color}` : ''}`);
  for (const d of extra) bad('extra', `${called(d)}: drawn only by us${d.ground || d.color ? `, ${d.ground || d.color}` : ''}`);
  return found;
}

const keysOf = (today, ours) => [...new Set([...Object.keys(today), ...Object.keys(ours)])].sort();

/** Parts: `{ key: { w, h, role?, draws } }`. */
export const compareParts = (today, ours) => keysOf(today, ours).map(key => ({ key, found: comparePart(key, today[key], ours[key]) }));

// The value at a moment, on a straight line between two samples; it keeps its last one.
function at(values, step, t) {
  const i = Math.min(t / step, values.length - 1), low = Math.floor(i), high = Math.min(low + 1, values.length - 1);
  return values[low] + (values[high] - values[low]) * (i - low);
}

/** Movements: `{ name: { step, <value>: [..] } }`, a value every `step` milliseconds. */
export const compareMoves = (today, ours) => keysOf(today, ours).map(key => {
  const a = today[key], b = ours[key];
  if (!a || !b) return { key, found: comparePart(key, a, b) };
  const found = [];
  for (const name of Object.keys({ ...a, ...b }).filter(n => n !== 'step')) {
    if (!a[name] || !b[name]) { found.push({ key, what: name, text: `${name}: moves only on ${a[name] ? 'today\'s' : 'our'} side` }); continue; }
    const way = Math.max(...a[name]) - Math.min(...a[name]) || 1, end = Math.max(a.step * a[name].length, b.step * b[name].length);
    let worst = { far: 0 };
    for (let t = 0; t <= end; t += a.step) {
      const one = at(a[name], a.step, t), two = at(b[name], b.step, t), far = Math.abs(one - two) / way;
      if (far > worst.far) worst = { far, t, one, two };
    }
    if (worst.far > LIMITS.motion + 1e-9) found.push({ key, what: name, text: `${name} at ${worst.t} ms: today ${off4(worst.one)}, ours ${off4(worst.two)} (${off(worst.far * 100)}% of the way, allowed ${LIMITS.motion * 100}%)` });
  }
  return { key, found };
});
const off4 = n => Math.round(n * 1e4) / 1e4;

// The paths where two values differ.
function differ(a, b, path = '') {
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b))
    return keysOf(a, b).flatMap(k => differ(a[k], b[k], path ? `${path}.${k}` : k));
  const show = v => (v === undefined ? 'none' : JSON.stringify(v).slice(0, 60));
  return show(a) === show(b) && JSON.stringify(a) === JSON.stringify(b) ? [] : [`${path}: today ${show(a)}, ours ${show(b)}`];
}

/** Calls to the helper program: `{ action: [{ method, params }] }`, in the order they were made. */
export const compareCalls = (today, ours) => keysOf(today, ours).map(key => {
  const a = today[key], b = ours[key];
  if (!a || !b) return { key, found: comparePart(key, a, b) };
  // The longest run of calls both make in the same order; what is left is missing, extra, or moved.
  const best = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) best[i][j] = a[i].method === b[j].method ? 1 + best[i + 1][j + 1] : Math.max(best[i + 1][j], best[i][j + 1]);
  const found = [], same = (one, two) => differ(one.params, two.params).forEach(text => found.push({ key, what: one.method, text: `${one.method} ${text}` }));
  const left = [], right = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i].method === b[j].method) same(a[i++], b[j++]);
    else if (j >= b.length || (i < a.length && best[i + 1][j] >= best[i][j + 1])) left.push(a[i++]);
    else right.push(b[j++]);
  }
  for (const call of left) {
    const k = right.findIndex(r => r.method === call.method);
    found.push({ key, what: call.method, text: k < 0 ? `${call.method}: not called by us${call.via === 'shell' ? ' (today from the desktop shell)' : ''}` : `${call.method}: called in another order` });
    if (k >= 0) same(call, right.splice(k, 1)[0]);
  }
  for (const call of right) found.push({ key, what: call.method, text: `${call.method}: called only by us` });
  return { key, found };
});

/** The wanted differences in a file of `key | what | why` lines. */
export function wanted(text) {
  return text.split('\n').map((line, i) => ({ line: line.trim(), nr: i + 1 })).filter(l => l.line && !l.line.startsWith('#')).map(({ line, nr }) => {
    const [key, what, ...why] = line.split('|').map(s => s.trim());
    if (!key || !what || !why.join('|')) throw new Error(`wanted differences, line ${nr}: needs "key | what | why", got "${line}"`);
    return { nr, why: why.join(' | '), used: 0, covers: d => (what === '*' || what === d.what) && new RegExp(`^${key.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(d.key) };
  });
}

/** The lines to print, and how many differences nobody asked for. */
export function report(results, wants = [], { quiet = false } = {}) {
  const lines = [];
  let bad = 0, fine = 0, asked = 0;
  for (const { key, found } of results) {
    const open = found.filter(d => { const w = wants.find(one => one.covers(d)); if (w) { w.used++; asked++; } return !w; });
    bad += open.length;
    if (!open.length) { fine++; if (!quiet) lines.push(`ok  ${key}${found.length ? ` (${found.length} wanted)` : ''}`); }
    for (const d of open) lines.push(`BAD ${key} | ${d.what} | ${d.text}`);
  }
  for (const w of wants) if (!w.used) lines.push(`note: wanted line ${w.nr} covers nothing`);
  lines.push(`${bad ? 'BAD' : 'ok '} ${fine} of ${results.length} alike, ${bad} differences, ${asked} wanted`);
  return { lines, bad };
}
