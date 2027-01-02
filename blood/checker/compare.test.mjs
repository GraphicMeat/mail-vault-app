// node --test checker/compare.test.mjs: today's side against itself, and against copies broken on purpose.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compareCalls, compareMoves, compareParts, report, wanted } from './lib/compare.mjs';

const data = name => JSON.parse(readFileSync(new URL(`data/${name}.json`, import.meta.url), 'utf8'));
const found = results => results.flatMap(r => r.found);
const parts = data('parts.blue-light'), moves = data('moves'), calls = data('calls');
/** Today's parts with one drawn thing changed. */
const broken = (key, kind, change) => { const copy = structuredClone(parts); change(copy[key].draws.find(d => d.kind === kind), copy); return found(compareParts(parts, copy)); };
// The blue of a color moved by `by`, one way or the other.
const step = (hex, by = 1) => { const n = parseInt(hex.slice(1), 16), blue = n & 255; return `#${(n - blue + (blue >= by ? blue - by : blue + by)).toString(16).padStart(6, '0')}`; };

test('every reading is like itself', () => {
  for (const name of ['parts.blue-light', 'parts.blue-dark', 'parts.teal-light', 'parts.teal-dark', 'window.blue-light', 'window.blue-dark'])
    assert.deepEqual(found(compareParts(data(name), data(name))), [], name);
  assert.deepEqual(found(compareMoves(moves, moves)), []);
  assert.deepEqual(found(compareCalls(calls, calls)), []);
});

test('two points and one color step (two where it is mixed) are found in every drawn thing of every part, one point is not', () => {
  let tried = 0;
  for (const key of Object.keys(parts)) parts[key].draws.forEach((d, i) => {
    const copy = change => { const c = { [key]: structuredClone(parts[key]) }; change(c[key].draws[i]); return found(compareParts({ [key]: parts[key] }, c)); };
    // A box that lies unseen on its own color is nobody's business; moving its color one step makes it seen.
    const unseen = d.kind === 'box' && !copy(c => { c.x += 2; }).length;
    for (const side of unseen ? [] : ['x', 'y', 'w', 'h']) { assert.notDeepEqual(copy(c => { c[side] += 2; }), [], `${key} ${i} ${side}`); tried++; }
    for (const ink of ['ground', 'border', 'color']) if (d[ink]) { assert.notDeepEqual(copy(c => { c[ink] = step(c[ink], d.mixed?.includes(ink) ? 2 : 1); }), [], `${key} ${i} ${ink}`); tried++; }
    if (d.kind !== 'box' || d.w > 3) assert.deepEqual(copy(c => { c.x += 1; }), [], `${key} ${i}`);
  });
  assert.ok(tried > 2000, `${tried} tries`);
});

test('a line says what is wrong, where, and by how much', () => {
  assert.deepEqual(broken('button.primary.rest', 'text', d => { d.x += 2; }).map(d => [d.what, /2, allowed 1/.test(d.text)]), [['x', true]]);
  assert.deepEqual(broken('button.primary.rest', 'text', d => { d.weight = 500; }).map(d => d.what), ['weight']);
  assert.deepEqual(broken('button.primary.rest', 'text', (d, all) => { delete all['switch.on.rest']; all['switch.on.other'] = all['switch.off.rest']; }).map(d => [d.key, d.what]),
    [['switch.on.other', 'extra'], ['switch.on.rest', 'missing']]);
  assert.deepEqual(broken('menu.plain.rest', 'text', (d, all) => { all['menu.plain.rest'].draws.splice(all['menu.plain.rest'].draws.indexOf(d), 1); }).map(d => d.what), ['missing']);
});

test('a wanted difference needs a reason, and only covers its own', () => {
  const copy = structuredClone(parts);
  copy['button.primary.rest'].draws.find(d => d.kind === 'text').x += 2;
  const results = compareParts(parts, copy);
  assert.equal(report(results, wanted('button.primary.* | x | the words sit on whole points')).bad, 0);
  assert.equal(report(results, wanted('button.primary.* | y | another one')).bad, 1);
  assert.equal(report(results).bad, 1);
  assert.throws(() => wanted('button.primary.* | x |'), /needs/);
});

test('a movement is followed between the samples, and a slower or later one is found', () => {
  const other = change => found(compareMoves({ a: moves['toast.enter'] }, { a: { ...moves['toast.enter'], ...change(moves['toast.enter']) } })).map(d => d.what);
  assert.deepEqual(other(m => ({ y: m.y.map(v => v * 1.005) })), []);
  assert.deepEqual(other(m => ({ y: [m.y[0], ...m.y] })), ['y']);
  assert.deepEqual(other(m => ({ opacity: m.opacity.map(v => v * 0.98) })), ['opacity']);
  assert.deepEqual(other(() => ({ opacity: undefined })), ['opacity']);
});

test('calls: a missing one, one too many, another order and another value are found', () => {
  const other = change => { const mine = structuredClone(calls); change(mine['star the open mail']); return found(compareCalls(calls, mine)).map(d => d.text); };
  assert.match(other(c => c.splice(1, 1)).join(), /^op_journal_queue: not called by us$/);
  assert.match(other(c => c.push({ method: 'mail.delete', params: {} })).join(), /^mail.delete: called only by us$/);
  assert.match(other(c => c.push(c.splice(1, 1)[0])).join(), /^op_journal_queue: called in another order$/);
  assert.match(other(c => { c[2].params.uid = 7; }).join(), /^imap_set_flags uid: today \d+, ours 7$/);
});
