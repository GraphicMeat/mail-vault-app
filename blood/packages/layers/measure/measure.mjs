// Reads MailVault's real overlays in Chromium: place, size, color and type of each panel and what is in it.
//   cd <app> && node node_modules/vite/bin/vite.js --config <here>/vite.config.mjs &
//   NODE_PATH=/opt/node-tools/node_modules node measure.mjs [folder for pictures]   writes today.json
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const { chromium } = createRequire(process.env.NODE_PATH + '/x.js')('playwright');
const pictures = process.argv[2];
const only = process.argv[3];
const at = `http://127.0.0.1:${process.env.PORT || 5183}/gallery`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(at);
await page.waitForFunction(() => window.states);
const states = (await page.evaluate(() => window.states)).filter((s) => !only || s.startsWith(only));

/** Everything drawn in the panels: [what, x, y, w, h, ground, edge, corner, ink, size, weight, line] */
function read() {
  const hex = (c) => {
    if (!c || c === 'none') return '';
    const d = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    d.fillStyle = c; d.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = d.getImageData(0, 0, 1, 1).data;
    return a ? '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('') + (a < 255 ? '/' + (a / 255).toFixed(2) : '') : '';
  };
  const n = (v) => Math.round(v * 100) / 100;
  const out = [];
  const roots = document.querySelectorAll('.review-popover, .review-panel, .mail-dialog, [data-toast-dock] > div > *, .ios-tooltip, [data-backdrop]');
  for (const root of new Set(roots)) for (const el of [root, ...root.querySelectorAll('*')]) {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    if (!r.width || !r.height || r.y >= innerHeight || el.closest('svg') !== (el.tagName === 'svg' ? el : null) || s.display === 'inline' && !el.textContent) continue;
    if (out.some((o) => o.el === el)) continue;
    const text = [...el.childNodes].filter((c) => c.nodeType === 3 && c.data.trim()).map((c) => c.data).join('');
    const edge = parseFloat(s.borderTopWidth) ? hex(s.borderTopColor) : '', ground = hex(s.backgroundColor);
    if (!text && !edge && !ground && el.tagName !== 'svg' && el !== root && !el.getAttribute('role')) continue;
    const row = [el === root ? 'panel' : el.tagName === 'svg' ? 'icon' : text || el.getAttribute('role') || el.dataset.testid || 'box', n(r.x), n(r.y), n(r.width), n(r.height), ground, edge, parseFloat(s.borderTopLeftRadius) || 0, hex(s.color)];
    if (text) row.push(parseFloat(s.fontSize), +s.fontWeight, parseFloat(s.lineHeight) || 0);
    if (s.boxShadow !== 'none' && !/rgba\(0, 0, 0, 0\) 0px 0px 0px 0px$/.test(s.boxShadow)) row.push('shadow ' + s.boxShadow);
    row.el = el;
    out.push(row);
  }
  return out.map((r) => [...r]);
}
const today = {};
const press = async (sel) => page.locator(sel).click();
async function open(state) {
  if (/^(select|info)/.test(state)) await press('[data-testid=face]');
  if (/^combo/.test(state)) await press('.review-combo button');
  if (/^tip/.test(state)) { await page.hover('[data-testid=face]'); const y = state === 'tip' ? 305 : 25; await page.mouse.move(600, 400); await page.mouse.move(408, y); await page.mouse.move(412, y + 1); }
  if (state === 'menu.key') for (const key of ['Tab', 'ArrowDown']) await page.keyboard.press(key);
  if (state === 'menu.hover') { await page.mouse.move(340, 180); await page.mouse.move(345, 181); }
  await page.waitForTimeout(1100);
}
for (const [palette, theme] of [['blue', 'light'], ['blue', 'dark'], ['graphite', 'light'], ['graphite', 'dark']]) {
  for (const state of states) {
    await page.mouse.move(5, 895);
    await page.goto(`${at}?state=${state}&palette=${palette}&theme=${theme}`);
    await page.evaluate(() => document.fonts.ready);
    await open(state);
    const rows = await page.evaluate(read);
    if (!rows.length) console.error('nothing in', state);
    // Places and type are the same in every palette: once is enough. Colors are kept for each.
    if (palette + theme === 'bluelight') today[state] = { rows };
    else (today[state].colors ??= {})[`${palette}.${theme}`] = rows.map((r) => [r[5], r[6], r[8]].join(' '));
    if (pictures && palette === 'blue') await page.screenshot({ path: `${pictures}/${state}.${theme}.png` });
  }
}
await browser.close();
if (!only) writeFileSync(new URL('today.json', import.meta.url), '{\n' + Object.entries(today).map(([k, v]) => ` ${JSON.stringify(k)}: {"rows": [\n${v.rows.map((r) => '  ' + JSON.stringify(r)).join(',\n')}],\n  "colors": ${JSON.stringify(v.colors)}}`).join(',\n') + '\n}\n');
else console.log(JSON.stringify(today, null, 1));
