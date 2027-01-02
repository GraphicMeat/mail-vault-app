// The orders page.blood gives to the web editor, tried on the real page in Chromium (the Mac runs it in WebKit).
// NODE_PATH=<node_modules with playwright> node --test screens/compose/editor.check.mjs
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
// The order stands in page.blood as a Blood string with two holes: what goes in, and where.
const line = read('page.blood').match(/fn insertion\(html: str, place: str\) -> str \{ "(.*)" \}/)[1];
const insertion = (html, place) => line
  .replace('${std.json.encode(html)}', () => JSON.stringify(html)).replace('$place', () => place);

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });
async function open(html) {
  const page = await browser.newPage({ viewport: { width: 600, height: 400 } });
  await page.route('**/*', route => route.abort());
  await page.addInitScript(() => { window.messages = []; window.webkit = { messageHandlers: { host: { postMessage: m => window.messages.push(JSON.parse(JSON.stringify(m))) } } }; });
  await page.goto('about:blank');
  await page.setContent(read('../../packages/editorpage/dist/editor.html'));
  await page.waitForFunction(() => window.messages.some(m => m.type === 'ready'));
  await page.evaluate(h => window.editor.set(h), html);
  return page;
}
const put = (page, html, place) => page.evaluate(insertion(html, place));
const get = async page => { await page.evaluate(() => window.editor.get(7)); return page.evaluate(() => window.messages.filter(m => m.type === 'html').at(-1).html); };
const changes = page => page.evaluate(() => window.messages.filter(m => m.type === 'change').length);
const SIGNED = '<p>Hello</p><p></p><p>--</p><p>Rowan</p>';

test('a template goes in at the end of what was written, above the signature, and one Undo takes it out', async () => {
  const page = await open(SIGNED); const was = await get(page);
  await put(page, '<p>One</p><p>Two</p>', 'end');
  const now = await get(page);
  assert.match(now, /Hello.*One.*Two.*--.*Rowan/s);
  assert.equal(now.match(/One/g).length, 1);
  assert.equal(await changes(page) > 0, true);
  await page.evaluate(() => window.editor.run('undo'));
  assert.equal(await get(page), was);
});
test('an answer of the AI takes the place of the own words only', async () => {
  const page = await open(SIGNED); const was = await get(page);
  await put(page, '<p>Shorter</p>', 'own');
  const now = await get(page);
  assert.match(now, /Shorter.*--.*Rowan/s); assert.doesNotMatch(now, /Hello/);
  await page.evaluate(() => window.editor.run('undo'));
  assert.equal(await get(page), was);
});
test('words go in at the caret', async () => {
  const page = await open('<p>ab</p>');
  await page.evaluate(() => window.editor.focus()); await page.waitForFunction(() => document.activeElement?.classList.contains('tiptap'));
  await page.keyboard.press('End'); await page.keyboard.press('ArrowLeft'); await page.waitForTimeout(100);
  await put(page, '<p>X</p>', 'caret');
  assert.match((await get(page)).replace(/<[^>]*>/g, ''), /^aXb$/);
});
test('an empty body, a signature alone', async () => {
  for (const place of ['caret', 'end', 'own']) {
    const empty = await open('<p></p>'); await put(empty, '<p>In</p>', place);
    assert.equal((await get(empty)).replace(/<[^>]*>/g, ''), 'In', place);
  }
  for (const place of ['end', 'own']) {
    const signed = await open('<p></p><p></p><p>--</p><p>Rowan</p>'); await put(signed, '<p>In</p>', place);
    assert.match(await get(signed), /^(?:(?!--).)*In.*--.*Rowan/s, place);
  }
});
test('every order of the bar is one the page knows', async () => {
  const bar = [...read('hud.blood').matchAll(/"([A-Za-z]+)", looks\.ICON_\w+, "editor\./g)].map(m => m[1]);
  assert.ok(bar.length >= 11, String(bar));
  const page = await open('<p>word</p>');
  await page.evaluate(() => window.editor.focus()); await page.waitForFunction(() => document.activeElement?.classList.contains('tiptap'));
  await page.keyboard.press('ControlOrMeta+A');
  for (const name of [...bar.filter(n => n !== 'link'), 'redo']) assert.equal(typeof await page.evaluate(n => window.editor.run(n), name), 'boolean', name);
  assert.equal(await page.evaluate(() => window.editor.run('link', { href: 'example.com', text: 'word' })), true);
  for (const [n, a] of [['placeholder', { text: 'x' }], ['spellcheck', { on: false }], ['caretToBody'], ['unlink']]) await page.evaluate(([n, a]) => window.editor.run(n, a), [n, a]);
});
test('the page shows its menus in the words page.blood hands it, and knows every key', async () => {
  const keys = [...read('page.blood').match(/const PAGE_WORDS[^=]*= \[(.*)\]/)[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
  const en = JSON.parse(read('../../packages/words/assets/words/en.json'));
  const page = await open('<p></p>');
  await page.evaluate(w => window.editor.run('words', w), Object.fromEntries(keys.map(k => [k, en[k]])));
  await page.evaluate(() => window.editor.focus()); await page.waitForFunction(() => document.activeElement?.classList.contains('tiptap'));
  await page.keyboard.type('/');
  const shown = await page.locator('.slash').innerText();
  assert.match(shown, /Bulleted list/); assert.doesNotMatch(shown, /editor\./);
});
