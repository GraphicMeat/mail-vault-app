// Reads every part of today's MailVault in every state and writes data/parts.<theme>.json.
//   node checker/today-parts.mjs [--build] [key]     with a key: prints that one in Blue light
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, open, STILL } from './lib/browser.mjs';
import { part, shoot } from './lib/look.mjs';
import { lines } from './lib/json.mjs';

export const THEMES = ['blue-light', 'blue-dark', 'teal-light', 'teal-dark'];
const data = resolve(dirname(fileURLToPath(import.meta.url)), 'data');

export async function readKey({ page, cdp }, key) {
  await page.mouse.move(890, 790);
  const { act, root, target } = await page.evaluate(k => window.show(k), key);
  const aim = page.locator(target || root).first();
  if (act === 'hover') await aim.hover({ force: true });
  if (act === 'pressed') { await aim.hover({ force: true }); await page.mouse.down(); }
  if (act === 'open') await aim.click();
  if (act === 'focus') {
    let there = false;
    for (let i = 0; i < 12 && !there; i++) {
      await page.keyboard.press('Tab');
      there = await aim.evaluate(el => el === document.activeElement || el.contains(document.activeElement));
    }
    if (!there) throw new Error(`${key}: the Tab key never reached it`);
  }
  if (act === 'blur') await page.evaluate(() => document.activeElement?.blur());
  // Two frames, so what react-aria does after the event is done too.
  await page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok))));
  await page.locator(root).first().evaluate(el => { document.querySelector('[data-part]')?.removeAttribute('data-part'); el.setAttribute('data-part', ''); });
  const found = part(await shoot(cdp), 'data-part');
  const said = await page.locator('[data-part]').evaluate(el => {
    const of = e => e && (e.getAttribute('role') || { BUTTON: 'button', INPUT: e.type === 'checkbox' ? 'checkbox' : 'textbox', TEXTAREA: 'textbox' }[e.tagName]);
    return of(el) || of(el.querySelector('[role]')) || of(el.querySelector('button,input')) || '';
  });
  if (act === 'pressed') { await page.mouse.move(890, 790); await page.mouse.up(); }
  return { ...(said && { role: said }), ...found };
}

export async function gallery(tab) {
  await tab.page.goto(`${tab.url}/gallery.html`);
  await tab.page.addStyleTag({ content: STILL });
  await tab.page.evaluate(() => Promise.all([...document.fonts].map(f => f.load())));
  return tab.page.evaluate(() => window.keys());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [only] = process.argv.slice(2).filter(a => !a.startsWith('--'));
  build(process.argv.includes('--build'));
  const tab = await open();
  try {
    const keys = await gallery(tab);
    if (only) console.log(lines({ [only]: await readKey(tab, only) }));
    else for (const theme of THEMES) {
      const [palette, mode] = theme.split('-');
      await tab.page.evaluate(([m, p]) => window.look(m, p), [mode, palette]);
      const parts = {};
      for (const key of keys) parts[key] = await readKey(tab, key);
      mkdirSync(data, { recursive: true });
      writeFileSync(resolve(data, `parts.${theme}.json`), lines(parts));
      console.log(`${theme}: ${keys.length} parts`);
    }
  } finally { await tab.close(); }
}
