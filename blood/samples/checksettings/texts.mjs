// node samples/checksettings/texts.mjs <today.json> <ours.json>
// Shows that the lines `settings.* | text` and `settings.* | weight` of wanted.txt hide nothing else than they say: texts
// that differ are compared without their blanks, and weights have to be the next heavier cut. Prints the pairs that still
// differ, and ends with 1 when there are others than the ones named here.
import { readFileSync } from 'node:fs';
import { compareParts } from '../../checker/lib/compare.mjs';

const [today, ours] = process.argv.slice(2, 4).map(f => JSON.parse(readFileSync(f, 'utf8')));
// Pairs that do differ, by the beginning of today's words, and why.
const KNOWN = {
  'Deletes this account': 'the last sentence stands by itself on today\'s side; here it goes on in the same text',
  '·Reading': 'the page and its section are two texts on today\'s side, one here',
  'rowan@': 'addresses in this repo end in example.com', 'rowan.marsh@': 'addresses in this repo end in example.com',
};
let all = 0, open = 0;
for (const { key, found } of compareParts(today, ours)) for (const d of found.filter(d => d.what === 'text')) {
  all++;
  const [, a, b] = /: today (.*), ours (.*)$/s.exec(d.text);
  if (a.replace(/\s+/g, '') === b.replace(/\s+/g, '')) continue;
  const why = Object.entries(KNOWN).find(([start]) => a.startsWith(start))?.[1];
  if (!why) open++;
  console.log(`${why ? 'known' : 'BAD'} ${key}\n  today ${a}\n  ours  ${b}${why ? `\n  ${why}` : ''}`);
}
for (const { key, found } of compareParts(today, ours)) for (const d of found.filter(d => d.what === 'weight')) {
  all++;
  const [, a, b] = /: today (\d+), ours (\d+)$/.exec(d.text);
  // The keys of the shortcuts' sheet: the face of one width has one cut.
  if ((a === '550' && b === '600') || (a === '650' && b === '700') || (key === 'settings.sheet.advanced' && a === '500' && b === '400')) continue;
  open++;
  console.log(`BAD ${key} ${d.text}`);
}
console.log(`${all} pairs, ${open} that differ by more than blanks`);
process.exit(open ? 1 : 0);
