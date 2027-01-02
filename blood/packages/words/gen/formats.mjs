// Writes assets/formats/*.json from Intl and date-fns: every date, time and number shape MailVault uses.
//   node gen/formats.mjs <mail-vault-app checkout>      (Node 22 or 24, full ICU)
// Each shape is taken apart into a template and name tables, then checked against Intl on random
// moments: a shape whose words depend on more than one field at a time stops the script.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const app = process.argv[2];
if (!app) throw new Error('usage: node gen/formats.mjs <mail-vault-app checkout>');
if (!/^v2[24]\./.test(process.version)) throw new Error(`Node 22 or 24, not ${process.version}`);
const need = createRequire(join(resolve(app), 'package.json'));
const { format } = need('date-fns');
const dfns = need('date-fns/locale');

const APP = { en: dfns.enUS, es: dfns.es, fr: dfns.fr, it: dfns.it, de: dfns.de, 'pt-BR': dfns.ptBR, ja: dfns.ja, ko: dfns.ko, 'zh-Hans': dfns.zhCN };

const clock = { hour: 'numeric', minute: '2-digit' };
const wd = { weekday: 'short', ...clock };
const when = { weekday: 'short', day: 'numeric', month: 'short', ...clock };
export const SHAPES = {
  Day: { month: 'short', day: 'numeric' },
  DayYear: { year: 'numeric', month: 'short', day: 'numeric' },
  MediumDate: { dateStyle: 'medium' },
  LongDate: { year: 'numeric', month: 'long', day: 'numeric' },
  FullDate: { dateStyle: 'full' },
  NumericDate: {},
  NumericDateTime: { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' },
  MinuteDate: { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  MediumDateTime: { dateStyle: 'medium', timeStyle: 'short' },
  LongDateTime: { dateStyle: 'long', timeStyle: 'short' },
  TimeSeconds: { timeStyle: 'medium' },
  Weekday: { weekday: 'long' },
  WeekdayShort: { weekday: 'short' },
  WeekdayNarrow: { weekday: 'narrow' },
  MonthYear: { month: 'long', year: 'numeric' },
  Month: { month: 'long' },
  MonthShort: { month: 'short' },
  MonthShortYear: { month: 'short', year: 'numeric' },
  Year: { year: 'numeric' },
  'Time': clock, 'Time.12': { ...clock, hour12: true }, 'Time.24': { ...clock, hour12: false },
  'WeekdayTime': wd, 'WeekdayTime.12': { ...wd, hour12: true }, 'WeekdayTime.24': { ...wd, hour12: false },
  'When': when, 'When.12': { ...when, hour12: true }, 'When.24': { ...when, hour12: false },
};
const FIELD = { year: 'y', month: 'M', day: 'd', weekday: 'E', hour: 'H', dayPeriod: 'P', minute: 'm', second: 's' };
const utc = (y, mo, d, h = 0, m = 0, s = 0) => new Date(Date.UTC(y, mo, d, h, m, s));
// The moment in the reference date with one field set to `i`. 2026-02-01 was a Sunday.
const AT = {
  M: [12, (i) => utc(2026, i, 15, 13, 5, 7)],
  d: [31, (i) => utc(2026, 0, i + 1, 13, 5, 7)],
  E: [7, (i) => utc(2026, 1, 1 + i, 13, 5, 7)],
  H: [24, (i) => utc(2026, 0, 15, i, 5, 7)],
  P: [24, (i) => utc(2026, 0, 15, i, 5, 7)],
  m: [60, (i) => utc(2026, 0, 15, 13, i, 7)],
  s: [60, (i) => utc(2026, 0, 15, 13, 5, i)],
};

// V8's format() and formatRange() write a plain space where ICU puts a narrow or thin one; formatToParts() does not.
const plain = (s) => s.replace(/[\u202f\u2009]/g, ' ');
let seed = 7;
const rand = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
const randomDate = () => utc(1971 + rand(100), rand(12), 1 + rand(28), rand(24), rand(60), rand(60));

function render(tables, pieces, a, b) {
  return pieces.map((p, i) => {
    if (i % 2 === 0) return p;
    const second = p[0] === '2';
    const spec = second ? p.slice(1) : p;
    const at = second ? b : a;
    const f = spec[0];
    if (f === 'y') return String(at.getUTCFullYear());
    const v = { M: at.getUTCMonth(), d: at.getUTCDate() - 1, E: at.getUTCDay(), H: at.getUTCHours(), P: at.getUTCHours(), m: at.getUTCMinutes(), s: at.getUTCSeconds() }[f];
    return tables[+spec.slice(1)][v];
  }).join('');
}

function localeData(tag) {
  const tables = [];
  const seen = new Map();
  const table = (values) => {
    const key = JSON.stringify(values);
    if (!seen.has(key)) { seen.set(key, tables.length); tables.push(values); }
    return seen.get(key);
  };
  const shapes = {};
  const dtf = (o) => new Intl.DateTimeFormat(tag, { ...o, timeZone: 'UTC' });

  for (const [name, options] of Object.entries(SHAPES)) {
    const f = dtf(options);
    const pieces = [''];
    for (const part of f.formatToParts(AT.H[1](13))) {
      if (part.type === 'literal') { pieces[pieces.length - 1] += plain(part.value); continue; }
      const field = FIELD[part.type];
      if (!field) throw new Error(`${tag} ${name}: part ${part.type}`);
      let spec = field;
      if (field !== 'y') {
        const [n, at] = AT[field];
        spec += table(Array.from({ length: n }, (_, i) => plain(f.formatToParts(at(i)).find((p) => p.type === part.type)?.value ?? '')));
      } else if (part.value.length !== 4) throw new Error(`${tag} ${name}: year ${part.value}`);
      pieces.push(spec, '');
    }
    shapes[name] = pieces;
    for (let i = 0; i < 3000; i++) {
      const at = randomDate();
      const want = f.format(at);
      const got = render(tables, pieces, at);
      if (got !== want) throw new Error(`${tag} ${name} ${at.toISOString()}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
    }
  }

  // The range of two days (search's date chip): four layouts, by what the two days share.
  const range = dtf({ dateStyle: 'medium' });
  const samples = { day: [utc(2026, 2, 5), utc(2026, 2, 5)], month: [utc(2026, 2, 5), utc(2026, 2, 9)], year: [utc(2026, 2, 5), utc(2026, 4, 9)], other: [utc(2025, 2, 5), utc(2026, 4, 9)] };
  const medium = Object.fromEntries(shapes.MediumDate.filter((_, i) => i % 2).map((s) => [s[0], s]));
  const pick = (kind) => {
    const [a, b] = samples[kind];
    const pieces = [''];
    for (const part of range.formatRangeToParts(a, b)) {
      if (part.type === 'literal') { pieces[pieces.length - 1] += part.value; continue; }
      // A range may pad a day where the single date does not ("05–10 nov" is "5–10 nov"): the table that
      // says what the part says is taken. The sample days are under 10, so padding shows.
      const second = part.source === 'endRange';
      const field = FIELD[part.type];
      let spec = field;
      if (field !== 'y') {
        const at = second ? b : a;
        const i = field === 'M' ? at.getUTCMonth() : at.getUTCDate() - 1;
        const count = field === 'M' ? 12 : 31;
        const candidates = [tables[+medium[field].slice(1)], Array.from({ length: count }, (_, n) => String(n + 1)), Array.from({ length: count }, (_, n) => String(n + 1).padStart(2, '0'))];
        const found = candidates.find((c) => c[i] === part.value);
        if (!found) throw new Error(`${tag} range: ${part.type} ${part.value}`);
        spec += table(found);
      }
      pieces.push((second ? '2' : '') + spec, '');
    }
    return pieces;
  };
  for (const kind of Object.keys(samples)) shapes[`Range.${kind}`] = pick(kind);
  for (let i = 0; i < 6000; i++) {
    let a = randomDate();
    let b = randomDate();
    // Half of the pairs close together, so every layout gets many.
    if (i % 2) b = new Date(a.getTime() + rand(40) * 86400000);
    if (b < a) [a, b] = [b, a];
    const kind = a.getUTCFullYear() !== b.getUTCFullYear() ? 'other' : a.getUTCMonth() !== b.getUTCMonth() ? 'year' : a.getUTCDate() !== b.getUTCDate() ? 'month' : 'day';
    const want = range.formatRange(a, b);
    const got = render(tables, shapes[`Range.${kind}`], a, b);
    if (got !== want) throw new Error(`${tag} range ${a.toISOString()} ${b.toISOString()}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
  }

  // What date-fns writes in words, for the date and time formats a person picks in Settings.
  const app = tag.startsWith('en') ? 'en' : tag;
  const fns = {};
  const names = (token, n, at) => { fns[token] = table(Array.from({ length: n }, (_, i) => format(at(i), token, { locale: APP[app] }))); };
  for (const t of ['MMM', 'MMMM', 'MMMMM', 'LLL', 'LLLL', 'LLLLL']) names(t, 12, (i) => new Date(2026, i, 15, 13));
  for (const t of ['EEE', 'EEEE', 'EEEEE', 'EEEEEE']) names(t, 7, (i) => new Date(2026, 1, 1 + i, 13));
  for (const t of ['a', 'aaa', 'aaaa', 'aaaaa']) names(t, 24, (i) => new Date(2026, 0, 15, i, 5));
  names('do', 31, (i) => new Date(2026, 0, i + 1, 13));

  // Numbers, with the marks Intl puts in them.
  const nf = (o) => new Intl.NumberFormat(tag, o);
  const part = (n, type) => nf().formatToParts(n).find((p) => p.type === type)?.value;
  const around = (f, n) => {
    const parts = f.formatToParts(n);
    const digit = (p) => ['integer', 'decimal', 'fraction', 'group'].includes(p.type);
    const first = parts.findIndex(digit);
    const last = parts.findLastIndex(digit);
    return [parts.slice(0, first).map((p) => p.value).join(''), parts.slice(last + 1).map((p) => p.value).join('')];
  };
  const unit = (u, display) => nf({ style: 'unit', unit: u, unitDisplay: display });
  const list = new Intl.ListFormat(tag, { type: 'unit', style: 'short' });
  // What stands between the items, which may be nothing.
  const between = (items) => {
    const out = list.format(items);
    return items.slice(1).map((item, i) => out.slice(out.indexOf(items[i]) + 1, out.indexOf(item)));
  };
  const [pair] = between(['A', 'B']);
  const four = between(['A', 'B', 'C', 'D']);
  const numbers = {
    group: part(1000000, 'group'), decimal: part(1.5, 'decimal'), min_group: nf().format(1000).length > 4 ? 1 : 2,
    percent: around(nf({ style: 'percent' }), 1.25),
    // Before and after the number, for one and for any other (German: "1ms", "2 ms").
    ms_one: around(unit('millisecond', 'narrow'), 1), ms: around(unit('millisecond', 'narrow'), 234),
    s_one: around(unit('second', 'narrow'), 1), s: around(unit('second', 'narrow'), 1.2),
    hours: Array.from({ length: 73 }, (_, i) => unit('hour', 'short').format(i)),
    minutes: Array.from({ length: 60 }, (_, i) => unit('minute', 'short').format(i)),
    list: [pair, four[0], four[1], four[2]],
  };
  for (const n of [0, 1, 2, 5, 11, 21, 100, 999]) {
    for (const [k, u] of [['ms', 'millisecond'], ['s', 'second']]) {
      const got = numbers[n === 1 ? `${k}_one` : k].join(nf({ maximumFractionDigits: 3 }).format(n));
      if (got !== unit(u, 'narrow').format(n)) throw new Error(`${tag} ${k} ${n}: ${unit(u, 'narrow').format(n)}`);
    }
  }
  const locale = new Intl.Locale(tag);
  const week = locale.getWeekInfo?.() ?? locale.weekInfo;
  return { first_day: week.firstDay % 7, tables, shapes, fns, ...numbers };
}

const out = new URL('../assets/formats/', import.meta.url).pathname;
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const write = (name, data) => writeFileSync(join(out, `${name}.json`), JSON.stringify(data));

for (const lang of Object.keys(APP).filter((l) => l !== 'en')) write(lang, localeData(lang));

// English is read in the computer's region. Regions that come out the same share one file.
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const regions = {};
const files = new Map();
const english = (tag) => {
  const data = localeData(tag);
  const key = JSON.stringify(data);
  if (!files.has(key)) { files.set(key, tag); write(tag, data); }
  return files.get(key);
};
for (const tag of ['en-US', 'en-GB']) regions[tag.slice(3)] = english(tag);
for (const a of LETTERS) for (const b of LETTERS) {
  const tag = `en-${a}${b}`;
  if (new Intl.DateTimeFormat(tag).resolvedOptions().locale === tag) regions[a + b] = english(tag);
}

// The region a language stands for when the computer names none, as `maximize()` says.
const likely = {};
const add = (tag) => {
  if (!Intl.DateTimeFormat.supportedLocalesOf([tag]).length) return;
  const { region } = new Intl.Locale(tag).maximize();
  if (region) likely[tag] = region;
};
const lower = LETTERS.toLowerCase();
for (const a of lower) for (const b of lower) add(a + b);
for (const tag of ['fil', 'yue', 'haw', 'gsw', 'zh-Hant', 'zh-Hans', 'sr-Latn', 'pa-Arab']) add(tag);
write('regions', { en: regions, likely });
console.log(`${files.size} English layouts for ${Object.keys(regions).length} regions, Node ${process.version}, ICU ${process.versions.icu}, CLDR ${process.versions.cldr}`);
