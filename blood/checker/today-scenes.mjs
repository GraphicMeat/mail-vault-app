// Today's MailVault in the states a screen package names, with the made-up mail:
//   node checker/today-scenes.mjs screens/<name>/scenes.mjs [--only state,state] [--dark] [--mac]
// --mac: as the window is on a Mac, into mac-light.json and mac-dark.json, without the parts that are drawn as in light.json
// and dark.json: `tools/screens.sh` takes those from there.
// Writes beside that file, in today/: light.json and dark.json (what is drawn, for compare.mjs), calls.json (what each
// state asked of the helper program), answers.json (what it was told, for `frame.made` and `mailvault --made-up`),
// without what checker/data/answers.json has already (--base writes that one instead),
// and with --pictures a PNG of the whole window for each state.
//
// scenes.mjs: export const scenes = { '<part>.<variant>.<state>': { at: '<selector of the part>', act: async page => {..}, settings: {..}, size: [w, h], fresh: true } }
// Scenes run one after the other in the same window; `fresh` starts it again, `settings` too: they are merged into
// the store `mailvault-settings` before the start (`theme: {..}` into `mailvault-theme`). `where` may be a list: { name: selector } to read more parts at once.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, NOW, open, STILL } from './lib/browser.mjs';
import { callLines, keep } from './lib/calls.mjs';
import { lines } from './lib/json.mjs';
import { part, shoot } from './lib/look.mjs';

const words = process.argv.slice(2), file = resolve(words[0] || ''), flag = name => words.includes(name);
const mac = flag('--mac'), look = mode => mac ? `mac-${mode}` : mode;
const only = words.includes('--only') ? words[words.indexOf('--only') + 1].split(',') : null;
if (!words[0] || !existsSync(file)) { console.error('which scenes.mjs?'); process.exit(2); }
const { scenes } = await import(pathToFileURL(file));
const out = join(dirname(file), 'today');
mkdirSync(out, { recursive: true });
const key = t => `${t.method} ${JSON.stringify(t.params)}`;
const BY_ITSELF = ['sync.events', 'daemon.heartbeat'];
build();

async function settle(page) {
  for (let before = -1, now = 0; before !== now;) {
    before = now;
    await page.clock.runFor(3000);
    await page.waitForTimeout(120);
    now = await page.evaluate(() => __calls.length);
  }
  // A fade that a slow machine has not finished would be read as another color.
  await page.evaluate(() => { for (const a of document.getAnimations()) if (Number.isFinite(a.effect?.getComputedTiming().endTime)) a.finish(); });
}
/** WebKit, in which the app runs on a Mac, gives a line whole points: 18 where Chromium has 18.9. */
async function wholeLines(page) {
  await page.evaluate(() => {
    const all = [...document.querySelectorAll('body, body *')].filter(e => e.checkVisibility()).map(e => [e, parseFloat(getComputedStyle(e).lineHeight)]);
    for (const [e, line] of all) if (line % 1) { e.dataset.wholeLine = e.style.lineHeight; e.style.setProperty('line-height', `${Math.floor(line + 0.001)}px`, 'important'); }
  });
  await page.clock.runFor(300);
  await page.waitForTimeout(60);
}
const usualLines = page => page.evaluate(() => { for (const e of document.querySelectorAll('[data-whole-line]')) { e.style.lineHeight = e.dataset.wholeLine; delete e.dataset.wholeLine; } });
// A later run with --only changes its own scenes and leaves the others.
const merged = (name, next) => ({ ...(only && existsSync(join(out, name)) ? JSON.parse(readFileSync(join(out, name), 'utf8')) : {}), ...next });

let bad = 0;
const told = new Map();
for (const mode of flag('--dark') ? ['light', 'dark'] : ['light']) {
  const parts = {}, calls = {};
  let tab = null;
  const start = async scene => {
    await tab?.close();
    const [width, height] = scene.size || [1440, 900];
    tab = await open({ width, height, colorScheme: mode });
    await tab.page.clock.install({ time: NOW });
    await tab.page.addInitScript(s => { globalThis.__settings = s; }, scene.settings || null);
    // What main.jsx does in the app's own window on a Mac: the window buttons stand over the top row (window-frame.css).
    if (mac) await tab.page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { configurable: true, get: () => 'MacIntel' });
      const own = () => document.documentElement?.classList.add('platform-mac', 'tauri-window', 'main-window');
      own(); document.addEventListener('DOMContentLoaded', () => {
        own();
        // A Mac's scroll bars lie over the page and take no room.
        document.head.append(Object.assign(document.createElement('style'), { textContent: '* { scrollbar-width: none !important; }' }));
      });
    });
    await tab.page.goto(`${tab.url}/window.html`);
    await tab.page.addStyleTag({ content: STILL });
    await tab.page.waitForSelector(scene.ready || '[data-testid=email-row]');
    await settle(tab.page);
  };
  try {
    for (const [name, scene] of Object.entries(scenes)) {
      if (only && !only.includes(name)) continue;
      try {
        if (!tab || scene.fresh || scene.settings || scene.size) await start(scene);
        const { page, cdp } = tab;
        await page.evaluate(() => { __calls.length = 0; });
        await scene.act?.(page);
        await settle(page);
        if (mac) await wholeLines(page);
        for (const [key, where] of typeof scene.at === 'string' ? [[name, scene.at]] : Object.entries(scene.at)) {
          await page.evaluate(w => {
            document.querySelector('[data-part]')?.removeAttribute('data-part');
            const at = document.querySelector(w);
            if (!at) throw new Error(`nothing matches ${w}`);
            at.setAttribute('data-part', '');
          }, where);
          parts[key] = part(await shoot(cdp), 'data-part');
        }
        if (mac) await usualLines(page);
        calls[name] = keep(await page.evaluate(() => __calls)).filter(c => !BY_ITSELF.includes(c.method));
        for (const t of await page.evaluate(() => __told.splice(0))) told.set(key(t), t);
        if (flag('--pictures')) await page.screenshot({ path: join(out, `${name}.${look(mode)}.png`) });
      } catch (e) { bad++; console.error(`BAD ${mode} ${name}: ${e.message.split('\n')[0]}`); }
    }
  } finally { await tab?.close(); }
  const all = merged(`${look(mode)}.json`, parts);
  if (mac) for (const [key, usual] of Object.entries(JSON.parse(readFileSync(join(out, `${mode}.json`), 'utf8')))) if (JSON.stringify(all[key]) === JSON.stringify(usual)) delete all[key];
  writeFileSync(join(out, `${look(mode)}.json`), lines(all));
  if (mode === 'light' && !mac) writeFileSync(join(out, 'calls.json'), callLines(merged('calls.json', calls)));
  console.log(`${mode}: ${Object.keys(parts).length} parts`);
}
const ANSWERS = new URL('data/answers.json', import.meta.url);
const write = (to, list) => writeFileSync(to, '[\n' + list.map(t => JSON.stringify(t)).join(',\n') + '\n]\n');
const before = only && existsSync(join(out, 'answers.json')) ? JSON.parse(readFileSync(join(out, 'answers.json'), 'utf8')) : [];
for (const t of before) if (!told.has(key(t))) told.set(key(t), t);
if (flag('--base')) write(ANSWERS, [...told.values()]);
else if (!mac) {
  const base = new Map(JSON.parse(readFileSync(ANSWERS, 'utf8')).map(t => [key(t), JSON.stringify(t.result)]));
  for (const [k, t] of told) if (base.get(k) === JSON.stringify(t.result)) told.delete(k);
  write(join(out, 'answers.json'), [...told.values()]);
}
console.log(`${told.size} answers`);
if (bad) process.exitCode = 1;
