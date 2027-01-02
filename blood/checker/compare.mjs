// node checker/compare.mjs <today.json> <ours.json> [--moves|--calls] [--only part,part] [--wanted file] [--quiet]
// Prints `ok` and `BAD` lines; the exit code is 1 when anything is BAD.
import { readFileSync } from 'node:fs';
import { keep } from './lib/calls.mjs';
import { compareCalls, compareMoves, compareParts, report, wanted } from './lib/compare.mjs';

const words = process.argv.slice(2), files = [], flags = {};
while (words.length) { const w = words.shift(); if (w === '--only' || w === '--wanted') flags[w.slice(2)] = words.shift(); else if (w.startsWith('--')) flags[w.slice(2)] = true; else files.push(w); }
if (files.length !== 2) { console.error('two files: today\'s side and ours'); process.exit(2); }
const only = flags.only?.split(',');
const [today, ours] = files.map(f => Object.fromEntries(Object.entries(JSON.parse(readFileSync(f, 'utf8'))).filter(([key]) => !only || only.some(o => key === o || key.startsWith(`${o}.`)))));
// Ours may come as it was sent; today's is kept without secrets, times and long lists.
const calls = (a, b) => compareCalls(a, Object.fromEntries(Object.entries(b).map(([name, made]) => [name, keep(made)])));
const against = flags.moves ? compareMoves : flags.calls ? calls : compareParts;
const { lines, bad } = report(against(today, ours), wanted(readFileSync(flags.wanted || new URL('wanted.txt', import.meta.url), 'utf8')), { quiet: !!flags.quiet });
console.log(lines.join('\n'));
if (bad || !Object.keys(today).length) process.exitCode = 1;
