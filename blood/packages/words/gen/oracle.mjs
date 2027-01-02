// Runs today's own code over every case and writes what the Blood tests must come to:
//   node gen/oracle.mjs <mail-vault-app checkout>     (Node 22 or 24; run gen/copy.mjs first)
// testdata/t.sha256, sample.tsv, plurals.tsv, moments.tsv, dates.sha256, dates.tsv.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const app = process.argv[2] && resolve(process.argv[2]);
if (!app) throw new Error('usage: node gen/oracle.mjs <mail-vault-app checkout>');
if (!/^v2[24]\./.test(process.version)) throw new Error(`Node 22 or 24, not ${process.version}`);
if (process.env.TZ !== 'Europe/Vilnius' || process.env.LANG !== 'en_US.UTF-8') {
  const { spawnSync } = await import('node:child_process');
  const run = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', env: { ...process.env, TZ: 'Europe/Vilnius', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } });
  process.exit(run.status ?? 1);
}
if (new Intl.DateTimeFormat().resolvedOptions().locale !== 'en-US') throw new Error('default locale must be en-US');

const need = createRequire(join(app, 'package.json'));
const here = new URL('..', import.meta.url).pathname;
const out = join(here, 'testdata');
mkdirSync(out, { recursive: true });
const LANGS = ['en', 'es', 'fr', 'it', 'de', 'pt-BR', 'ja', 'ko', 'zh-Hans'];
const catalogs = Object.fromEntries(LANGS.map((l) => [l, JSON.parse(readFileSync(join(here, 'assets/words', `${l}.json`), 'utf8'))]));
const sha = (s) => createHash('sha256').update(s).digest('hex');

// ---- today's code, with the settings store and the catalog stood in for ----
const source = (p) => readFileSync(join(app, 'src', p), 'utf8');
/** One `function name(…) {…}` as it stands in a file that cannot be imported here. */
const cut = (file, name) => {
  const text = source(file);
  const start = text.search(new RegExp(`(export )?(const ${name} = |function ${name}\\()`));
  if (start < 0) throw new Error(`${name} not found in ${file}`);
  const body = text.slice(start).replace(/^export /, '');
  const end = body.startsWith('const ') ? body.indexOf(body.match(/\n\S[^\n]*;\n/)[0]) + body.match(/\n\S[^\n]*;\n/)[0].length : body.indexOf('\n}\n') + 3;
  return body.slice(0, end);
};
const entry = `
export { formatEmailDateWith, formatDateOnlyWith, formatTimeOf, formatPattern, intlLocaleFor, formatIntl } from './utils/emailDateCore.js';
export { formatTime, formatDateTime, formatRowDateTime, formatDateLong, formatMonthYear, formatWeekdayShort } from './utils/dateFormat.js';
export { formatRelativeTime } from './utils/emailParser.js';
export { formatBytes } from './utils/formatBytes.js';
export { translate, lookup } from './i18n/core.js';
`;
const stubs = {
  name: 'stubs',
  setup(b) {
    b.onResolve({ filter: /(settingsStore|\/i18n(\/index(\.js)?)?)$/ }, (a) => ({ path: a.path.includes('settingsStore') ? 'store' : 'i18n', namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({
      contents: a.path === 'store'
        ? 'export const useSettingsStore = { getState: () => globalThis.__settings };'
        : 'export const t = (k, v) => globalThis.__t(k, v); export const getLocale = () => globalThis.__lang; export const useT = () => t; export const tErr = String; export const isUiString = () => false;',
    }));
  },
};
const esbuild = need('esbuild');
const built = await esbuild.build({ stdin: { contents: entry, resolveDir: join(app, 'src') }, bundle: true, write: false, format: 'esm', platform: 'node', plugins: [stubs], nodePaths: [join(app, 'node_modules')], define: { 'import.meta.env': '{}' }, logLevel: 'error' });
const bundle = join(process.env.TMPDIR ?? '/tmp', `words-oracle-${process.pid}.mjs`);
writeFileSync(bundle, built.outputFiles[0].text);
const today = await import(bundle);

let tag = '';
Object.defineProperty(globalThis, 'navigator', { configurable: true, get: () => ({ language: tag, languages: [tag] }) });
const use = (lang, system) => {
  globalThis.__lang = lang;
  tag = system;
  globalThis.__t = (k, v) => today.translate(catalogs[lang], catalogs.en, lang, k, v);
};
const t = (k, v) => globalThis.__t(k, v);
const getLocale = () => globalThis.__lang;
const local = (file, name, extra = '') => new Function('t', 'getLocale', 'formatDateTime', 'intlLocale', `${extra}\n${cut(file, name)}\nreturn ${name};`)(t, getLocale, null, () => today.intlLocaleFor(getLocale()));

// ---- t(): every key, without a count and with each ----
const COUNTS = [null, 0, 1, 2, 5, 11, 21, 1000000];
const slotSource = source('i18n/T.jsx').match(/const SLOT = \/(.*)\/g;/)[1];
/** T.jsx's loop, over its own pattern: the parts of a sentence. */
const runs = (s) => {
  const SLOT = new RegExp(slotSource, 'g');
  const list = [];
  let last = 0;
  for (let m = SLOT.exec(s); m; m = SLOT.exec(s)) {
    if (m.index > last) list.push(['-', s.slice(last, m.index)]);
    list.push([m[1], m[2]]);
    last = m.index + m[0].length;
  }
  if (last < s.length) list.push(['-', s.slice(last)]);
  return list;
};
const line = (lang, key, count) => {
  const counted = count === null ? undefined : { count };
  const template = today.lookup(catalogs[lang], catalogs.en, lang, key, counted);
  const vars = count === null ? {} : { count };
  for (const [, name] of template.matchAll(/\{\{(\w+)\}\}/g)) if (name !== 'count') vars[name] = `«${name}»`;
  return today.translate(catalogs[lang], catalogs.en, lang, key, count === null && !Object.keys(vars).length ? undefined : vars);
};
const keysOf = (lang) => {
  const all = new Set();
  for (const key of [...Object.keys(catalogs.en), ...Object.keys(catalogs[lang])]) {
    all.add(key);
    all.add(key.replace(/_(zero|one|two|few|many|other)$/, ''));
  }
  return [...all].sort();
};
const hashes = [];
const sample = [];
for (const lang of LANGS) {
  const keys = keysOf(lang);
  const text = [];
  for (const key of keys) for (const count of COUNTS) {
    const said = line(lang, key, count);
    text.push(`${key}\t${count ?? ''}\t${said}\n`);
    for (const run of said.includes('</') ? runs(said) : []) text.push(`${run[0]}:${run[1]}|`);
  }
  hashes.push(`${lang}\t${sha(text.join(''))}\t${keys.length}\n`);
  // A readable slice: plural keys, then slots, then a spread of the rest.
  const plural = keys.filter((k) => `${k}_one` in catalogs.en);
  const marked = keys.filter((k) => (catalogs[lang][k] ?? '').includes('</'));
  const picked = [
    ...[0, 1, 2].flatMap((i) => COUNTS.slice(1).map((c) => [plural[i * 7], c])),
    ...marked.slice(0, 2).map((k) => [k, null]),
    ...keys.filter((_, i) => i % 2300 === 11).map((k) => [k, null]),
  ];
  for (const [key, count] of picked) sample.push(`${lang}\t${key}\t${count ?? ''}\t${line(lang, key, count).replaceAll('\n', '\\n')}\n`);
}
writeFileSync(join(out, 't.sha256'), hashes.join(''));
writeFileSync(join(out, 'sample.tsv'), sample.join(''));

// ---- plural categories, over far more numbers than the catalogs are asked about ----
const numbers = [...Array(1300).keys(), 999999, 1000000, 1000001, 1000002, 1001000, 2000000, 3000000, 10000000, 100000000, 1000000000, -1, -2, -5, -1000000];
writeFileSync(join(out, 'plurals.tsv'), `${numbers.join(' ')}\n` + LANGS.map((l) => `${l}\t${numbers.map((n) => new Intl.PluralRules(l).select(n)[1]).join('')}\n`).join(''));

// ---- dates: the moments ----
const at = (y, mo, d, h = 12, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime() / 1000;
const moments = [
  at(2025, 12, 31, 23, 59, 59), at(2026, 1, 1, 0, 0, 0), at(2026, 12, 31, 23, 59, 59), at(2027, 1, 1, 0, 0, 1), at(1999, 12, 31, 23, 59, 59),
  at(2024, 2, 28, 23, 59, 59), at(2024, 2, 29, 0, 0, 0), at(2024, 2, 29, 12, 30), at(2024, 3, 1, 0, 0), at(2000, 2, 29, 9, 5), at(2100, 2, 28, 18, 45),
  at(2026, 6, 15, 0, 0), at(2026, 6, 15, 0, 5), at(2026, 6, 15, 1, 5), at(2026, 6, 15, 11, 59), at(2026, 6, 15, 12, 0), at(2026, 6, 15, 12, 59), at(2026, 6, 15, 13, 5), at(2026, 6, 15, 23, 59),
  ...Array.from({ length: 24 }, (_, h) => at(2026, 9, 9, h, (h * 7) % 60, (h * 13) % 60)),
  ...Array.from({ length: 12 }, (_, m) => at(2026, m + 1, 5 + m, 8, 30)),
  ...Array.from({ length: 7 }, (_, d) => at(2026, 8, 2 + d, 17, 4)),
  // The clocks go forward at 03:00 on 29 March and back at 04:00 on 25 October.
  at(2026, 3, 29, 2, 59), at(2026, 3, 29, 2, 59) + 60, at(2026, 3, 29, 4, 30), at(2026, 3, 28, 23, 30), at(2026, 3, 30, 0, 30),
  at(2026, 10, 25, 2, 59), at(2026, 10, 25, 3, 30), at(2026, 10, 25, 3, 30) + 3600, at(2026, 10, 24, 23, 30), at(2026, 10, 26, 0, 30), at(2025, 3, 30, 4, 0), at(2025, 10, 26, 3, 0),
];
const AFTER = [-400 * 86400, -86400, -600, -200, 30, 90, 1800, 3700, 80000, 90000, 2 * 86400, 3 * 86400, 5 * 86400, 6 * 86400, 7 * 86400, 8 * 86400, 200 * 86400];
const pairs = moments.flatMap((m) => AFTER.map((d) => [m, m + d]));
const offset = (s) => -new Date(s * 1000).getTimezoneOffset() * 60;
writeFileSync(join(out, 'moments.tsv'), moments.map((m) => `${m}\t${offset(m)}\n`).join('') + '\n' + pairs.map(([a, n]) => `${a}\t${offset(a)}\t${n}\t${offset(n)}\n`).join(''));

const FORMATS = ['auto', 'MM/dd/yyyy', 'dd/MM/yyyy', 'yyyy-MM-dd', 'dd MMM yyyy', 'custom', 'custom', ''];
const CUSTOM = [null, null, null, null, null, 'EEE d MMM yy', '', null];
const TIMES = ['auto', '12h', '24h'];
const prefs = (i) => ({ dateFormat: FORMATS[i % 8], customDateFormat: CUSTOM[i % 8] ?? '', timeFormat: TIMES[i % 3] });
const PATTERNS = ['EEEE, MMMM do yyyy', 'EEE d MMM yy', 'dd.MM.yyyy HH:mm:ss', 'h:mm aaa', "yyyy-MM-dd'T'HH:mm", "d 'de' MMMM", 'LLL LLLL LLLLL', 'MMMMM EEEEE EEEEEE', 'E EE a aa aaaa aaaaa', "h 'o''clock' a", "''yy M/d/y, H:m:s", 'yyy yyyyy do', 'MMM d, yyyy', 'wrong', 'YYYY', 'DD', 'nn', 'd. M. \'', '年 MMM'];

const clock = { hour: 'numeric', minute: '2-digit' };
const wd = { weekday: 'short', ...clock };
const when = { weekday: 'short', day: 'numeric', month: 'short', ...clock };
const SHAPES = [
  ['Day', { month: 'short', day: 'numeric' }], ['DayYear', { year: 'numeric', month: 'short', day: 'numeric' }], ['MediumDate', { dateStyle: 'medium' }],
  ['LongDate', { year: 'numeric', month: 'long', day: 'numeric' }], ['FullDate', { dateStyle: 'full' }], ['NumericDate', {}],
  ['NumericDateTime', { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }],
  ['MinuteDate', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }],
  ['MediumDateTime', { dateStyle: 'medium', timeStyle: 'short' }], ['LongDateTime', { dateStyle: 'long', timeStyle: 'short' }], ['TimeSeconds', { timeStyle: 'medium' }],
  ['Weekday', { weekday: 'long' }], ['WeekdayShort', { weekday: 'short' }], ['WeekdayNarrow', { weekday: 'narrow' }], ['MonthYear', { month: 'long', year: 'numeric' }],
  ['Month', { month: 'long' }], ['MonthShort', { month: 'short' }], ['MonthShortYear', { month: 'short', year: 'numeric' }], ['Year', { year: 'numeric' }],
  ['Time', clock], ['Time12', { ...clock, hour12: true }], ['Time24', { ...clock, hour12: false }],
  ['WeekdayTime', wd], ['WeekdayTime12', { ...wd, hour12: true }], ['WeekdayTime24', { ...wd, hour12: false }],
  ['DayTime', when], ['DayTime12', { ...when, hour12: true }], ['DayTime24', { ...when, hour12: false }],
];

const regions = JSON.parse(readFileSync(join(here, 'assets/formats/regions.json'), 'utf8'));
const english = [...new Set(Object.values(regions.en))].map((file) => file);
const CASES = [
  ...LANGS.filter((l) => l !== 'en').map((l) => [l, 'en-US']),
  ...english.map((tag) => ['en', tag]),
  // Computers in another language, and ones that name none.
  ...['', 'C', 'en', 'lt-LT', 'lt', 'de', 'de-CH', 'ja-JP', 'pt-BR', 'zh-Hant', 'sr-Latn', 'en-BR', 'tlh'].map((tag) => ['en', tag]),
];

const groups = [];
const readable = [];
for (const [lang, system] of CASES) {
  use(lang, system);
  const region = today.intlLocaleFor(lang);
  const chart = lang === 'en' ? 'en-GB' : lang;
  const formatters = [region, lang, chart].map((loc) => SHAPES.map(([, o]) => new Intl.DateTimeFormat(loc, o)));
  const say = (group, lines) => {
    groups.push(`${lang}\t${system}\t${group}\t${sha(lines.join('\n'))}\t${lines.length}\n`);
    const shown = (lang === 'en' ? ['en-US', 'lt-LT'].includes(system) : true);
    // A readable slice of each group.
    if (shown && ['ja', 'de', 'pt-BR', 'en'].includes(lang)) for (const i of [1, 101]) if (lines[i] !== undefined) readable.push(`${lang}\t${system}\t${group}\t${i}\t${lines[i]}\n`);
  };
  SHAPES.forEach(([name], i) => say(name, moments.flatMap((m) => formatters.map((f) => f[i].format(new Date(m * 1000))))));
  say('Range', moments.flatMap((m, i) => [0, 86400, 40 * 86400, 400 * 86400].map((d) => {
    const pick = [region, lang, chart][i % 3];
    return new Intl.DateTimeFormat(pick, { dateStyle: 'medium' }).formatRange(new Date(m * 1000), new Date((m + d) * 1000));
  })));
  say('patterns', moments.flatMap((m) => PATTERNS.map((p) => {
    try { return today.formatPattern(new Date(m * 1000), p, lang); } catch { return '!'; }
  })));
  const timeAgo = local('components/settings/BillingSettings.jsx', 'timeAgo');
  const lists = { email: [], only: [], always: [], relative: [], ago: [] };
  pairs.forEach(([a, n], i) => {
    const s = prefs(i);
    globalThis.__settings = s;
    const date = new Date(a * 1000);
    const now = new Date(n * 1000);
    lists.email.push(today.formatEmailDateWith(date, { ...s, appLocale: lang, translate: t, now }));
    lists.only.push(today.formatDateOnlyWith(date, { ...s, appLocale: lang, now }));
    lists.always.push(today.formatDateOnlyWith(date, { ...s, appLocale: lang, now, alwaysShowYear: true }));
    const Real = Date;
    globalThis.Date = class extends Real { constructor(...x) { super(...(x.length ? x : [n * 1000])); } static now() { return n * 1000; } };
    try {
      lists.relative.push(today.formatRelativeTime(new Real(a * 1000).toISOString()));
      lists.ago.push(timeAgo(new Real(a * 1000).toISOString()));
    } finally { globalThis.Date = Real; }
  });
  for (const [k, v] of Object.entries(lists)) say(k, v);
  const store = { time: [], dateTime: [], long: [], monthYear: [], short: [] };
  moments.forEach((m) => {
    for (let i = 0; i < 24; i++) {
      globalThis.__settings = prefs(i);
      const d = new Date(m * 1000);
      store.time.push(today.formatTime(d));
      store.dateTime.push(today.formatDateTime(d));
      store.long.push(today.formatDateLong(d));
    }
    const d = new Date(m * 1000);
    store.monthYear.push(today.formatMonthYear(d.getFullYear(), d.getMonth() + 1));
    store.short.push(today.formatWeekdayShort(d));
  });
  for (const [k, v] of Object.entries(store)) say(k, v);

  // Numbers, durations, lists and sizes.
  const COUNT = [0, 1, 12, 999, 1000, 1001, 4321, 9999, 10000, 100000, 123456, 1000000, 1234567890, -1234];
  const BYTES = [0, 1, 512, 1023, 1024, 1025, 1075, 1280, 1331, 2048, 10239, 1048575, 1048576, 1310720, 10485760, 104857599, 1073741823, 1073741824, 1342177280, 5368709120, 5e12, 123456789012];
  const MS = [0, 1, 2, 234, 949, 950, 999, 1000, 1004, 1005, 1049, 1050, 1150, 2000, 7355, 7360, 59999, 1234567];
  const search = local('components/SearchBar.jsx', 'formatDuration');
  const net = local('components/settings/views/NetworkActivityView.jsx', 'formatDuration');
  const delay = local('components/scheduled/SendLater.jsx', 'formatDelay');
  const sizes = [
    today.formatBytes,
    local('components/compose/AttachmentChip.jsx', 'sizeLabel').bind(null, t),
    local('components/settings/BackupAccountCard.jsx', 'formatSize'),
    local('components/TimeCapsule.jsx', 'formatBytes'),
  ];
  say('count', COUNT.map((n) => Number(n).toLocaleString(lang)));
  say('duration', MS.map((ms) => search(ms)));
  say('net', MS.map((ms) => net(ms, lang)));
  say('percent', [50, 85, 100, 115, 150, 1000, 12345].map((p) => new Intl.NumberFormat(lang, { style: 'percent' }).format(p / 100)));
  say('delay', [...Array(200).keys(), 719, 720, 1439, 1440, 4320].map((m) => delay(m)));
  say('list', [1, 2, 3, 4, 6].map((n) => new Intl.ListFormat(lang, { type: 'unit', style: 'short' }).format(['A', 'B', 'C', 'D', 'E', 'F'].slice(0, n))));
  sizes.forEach((f, i) => say(`size${i}`, BYTES.map((b) => f(b))));
}
const amount = await esbuild.transform(cut('utils/pricing.js', 'formatAmount'), {});
const formatAmount = new Function(`${amount.code}\nreturn formatAmount;`)();
const money = ['usd', 'eur', 'gbp'].flatMap((c) => [0, 5, 100, 350, 400, 4999, 123400, 100000050].map((n) => formatAmount(n, c)));
groups.push(`-\t-\tmoney\t${sha(money.join('\n'))}\t${money.length}\n`);
writeFileSync(join(out, 'dates.sha256'), groups.join(''));
writeFileSync(join(out, 'dates.tsv'), readable.join(''));
console.log(`${hashes.length} languages, ${CASES.length} date cases, ${moments.length} moments, ${pairs.length} pairs, ${groups.length} groups, Node ${process.version}`);
