// Rewrite test/expected from the app's own path: node test/expected.js
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { referenceScript } from './reference.js';

// require, so a playwright installed globally (NODE_PATH) is found too.
const { chromium } = createRequire(import.meta.url)('playwright');
const root = new URL('..', import.meta.url);
const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent('<!doctype html><body></body>');
await page.addScriptTag({ content: await referenceScript() });
for (const name of readdirSync(new URL('samples/', root))) {
  const input = readFileSync(new URL(`samples/${name}`, root), 'utf8').trim();
  writeFileSync(new URL(`test/expected/${name}`, root), await page.evaluate(html => window.appHtml(html), input));
}
await browser.close();
