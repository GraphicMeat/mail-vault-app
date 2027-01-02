// Reads MailVault's own controls in Chromium and writes today.json beside this file.
// From the app's folder:  NODE_PATH=... node <here>/measure.mjs [--shots folder]
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire('/opt/node-tools/node_modules/')('playwright');
const here = dirname(fileURLToPath(import.meta.url));
const port = process.env.PORT || 5182;
const shots = process.argv.includes('--shots') && process.argv[process.argv.indexOf('--shots') + 1];
if (shots) mkdirSync(shots, { recursive: true });
const LOOKS = [['blue', 'light'], ['blue', 'dark'], ['sage', 'light'], ['sage', 'dark']];

// In the page: every number of one control. A color is "rrggbb", with "@alpha" when it is see-through.
function read(item) {
  const px = (v) => Math.round(parseFloat(v) * 100) / 100 || 0;
  const color = (text) => {
    let m = text.match(/^rgba?\(([^)]+)\)/), rgb, a = 1;
    if (m) { const n = m[1].split(/[, /]+/).map(Number); rgb = n.slice(0, 3); a = n[3] ?? 1; }
    else if ((m = text.match(/^color\(srgb ([^)]+)\)/))) { const n = m[1].split(/[ /]+/).map(Number); rgb = n.slice(0, 3).map((x) => Math.round(x * 255)); a = n[3] ?? 1; }
    else return text;
    if (a === 0) return 'none';
    return rgb.map((x) => Math.round(x).toString(16).padStart(2, '0')).join('') + (a < 1 ? '@' + Math.round(a * 1000) / 1000 : '');
  };
  let root = item.dataset.at ? item.querySelector(item.dataset.at) : item.firstElementChild;
  if (root.hasAttribute('data-skip')) root = root.firstElementChild;
  const one = (el, pseudo, from) => {
    const s = getComputedStyle(el, pseudo), r = el.getBoundingClientRect(), o = from?.getBoundingClientRect();
    const svg = el instanceof SVGElement;
    const box = pseudo ? { x: px(s.left) + (new DOMMatrix(s.transform).e || 0), y: px(s.top), w: px(s.width), h: px(s.height) }
      : { ...(o && { x: px(r.x - o.x), y: px(r.y - o.y) }), w: px(r.width), h: px(r.height) };
    if (!svg) Object.assign(box, {
      pad: [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft].map(px), edge: px(s.borderTopWidth), corner: px(s.borderTopLeftRadius),
      ...(!pseudo && { size: px(s.fontSize), line: px(s.lineHeight), weight: +s.fontWeight, gap: px(s.columnGap) }) });
    const look = { bg: color(s.backgroundColor), ink: color(s.color) };
    if (box.edge) look.edge = color(s.borderTopColor);
    if (s.opacity !== '1') look.opacity = +s.opacity;
    if (s.filter !== 'none') look.filter = s.filter;
    if (s.boxShadow !== 'none') look.shadow = s.boxShadow.replace(/(rgba?|color)\([^)]*\)/g, color);
    if (s.outlineStyle !== 'none' && px(s.outlineWidth)) look.ring = [color(s.outlineColor), px(s.outlineWidth), px(s.outlineOffset)];
    if (s.textDecorationLine !== 'none') look.line = s.textDecorationLine;
    if (svg && el.tagName === 'circle') look.stroke = color(s.stroke);
    return { box, look };
  };
  const out = { '': one(root) };
  for (const [name, sel] of Object.entries(JSON.parse(item.dataset.subs || '{}'))) {
    const el = sel.startsWith('::') ? root : root.querySelector(sel);
    if (el) out[name] = one(el, sel.startsWith('::') ? sel : undefined, root);
  }
  return out;
}

const server = spawn(process.execPath, [join(process.cwd(), 'node_modules/vite/bin/vite.js'), '--config', join(here, 'vite.config.mjs')], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PORT: port } });
await new Promise((ok, no) => { server.stdout.on('data', (d) => /Local/.test(d) && ok()); server.on('exit', () => no(new Error('the server stopped'))); });
const browser = await chromium.launch();
try {
  const parts = {}, looks = {};
  for (const [palette, theme] of LOOKS) {
    const page = await browser.newPage({ viewport: { width: 1240, height: 2400 }, deviceScaleFactor: shots ? 1 : 2 });
    page.on('pageerror', (e) => console.error(e.stack));
    await page.goto(`http://127.0.0.1:${port}/gallery?palette=${palette}&theme=${theme}`);
    await page.waitForSelector('[data-k="section.nav"]', { timeout: 25000 });
    // The built app has the controls' rules after index.css; the dev server puts them before.
    await page.evaluate(() => document.head.append(...[...document.querySelectorAll('style')].filter((s) => /sharedControls\.css$/.test(s.dataset.viteDevId))));
    await page.evaluate(() => document.fonts.ready);
    await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });
    const look = (looks[`${palette}-${theme}`] = {});
    if (shots) await page.screenshot({ path: join(shots, `${palette}-${theme}.png`), fullPage: true });
    for (const key of await page.$$eval('[data-k]', (all) => all.map((e) => e.dataset.k))) {
      const item = page.locator(`[data-k="${key}"]`);
      const keep = (state, got) => {
        for (const [sub, { box, look: colors }] of Object.entries(got)) {
          const name = sub ? `${key}/${sub}` : key;
          if (palette === 'blue' && theme === 'light' && state === 'rest') parts[name] = box;
          const before = look[name]?.rest;
          const changed = before ? Object.fromEntries(Object.entries(colors).filter(([k, v]) => JSON.stringify(before[k]) !== JSON.stringify(v))) : colors;
          if (state === 'rest' || Object.keys(changed).length) (look[name] ??= {})[state] = changed;
        }
      };
      await page.mouse.move(1235, 2);
      keep('rest', await item.evaluate(read));
      const states = (await item.getAttribute('data-states'))?.split(' ') ?? [];
      const at = await item.evaluateHandle((e) => { let r = e.dataset.at ? e.querySelector(e.dataset.at) : e.firstElementChild; return r.hasAttribute('data-skip') ? r.firstElementChild : r; });
      if (states.includes('hover')) { await at.hover(); keep('hover', await item.evaluate(read)); }
      if (states.includes('press')) { await at.hover(); await page.mouse.down(); keep('press', await item.evaluate(read)); await page.mouse.move(1235, 2); await page.mouse.up(); }
      if (states.includes('focus')) {
        // By the Tab key, so that the ring shows: a marker just before it takes the focus first.
        await page.mouse.move(1235, 2);
        await item.evaluate((e) => { const m = document.createElement('span'); m.tabIndex = 0; m.id = 'before'; e.prepend(m); m.focus(); if (e.dataset.at === undefined) m.style.display = 'contents'; });
        await item.evaluate((e) => { const m = document.getElementById('before'); m.style.cssText = 'position:absolute'; e.parentNode.insertBefore(m, e); m.focus(); });
        await page.keyboard.press('Tab');
        keep('focus', await item.evaluate(read));
        await page.keyboard.press('Escape');
        await page.evaluate(() => { document.activeElement?.blur(); document.getElementById('before')?.remove(); });
      }
    }
    await page.close();
  }
  if (!shots) {
    const lines = (o, tab) => '{\n' + Object.entries(o).map(([k, v]) => `${tab}${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n') + '\n}';
    writeFileSync(join(here, 'today.json'), `{"parts": ${lines(parts, ' ')},\n"looks": {\n${Object.entries(looks).map(([k, v]) => `"${k}": ${lines(v, ' ')}`).join(',\n')}\n}}\n`);
  }
  console.log(Object.keys(parts).length, 'parts read');
} finally {
  await browser.close();
  server.kill();
}
