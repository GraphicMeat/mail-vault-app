// What menus.js adds: the "/" menu, the card over a link, and words put in from outside.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const file = new URL('../dist/editor.html', import.meta.url);
const WORDS = {
  'editor.slash.label': 'Einfügen', 'editor.slash.emoji': 'Emoji', 'editor.slash.emojiHint': 'Suchen',
  'editor.slash.bulletList': 'Aufzählung', 'editor.slash.bulletListHint': 'Eine Liste', 'editor.slash.numberedList': 'Nummern',
  'editor.slash.quote': 'Zitat', 'editor.slash.codeBlock': 'Code', 'editor.slash.divider': 'Linie',
  'editor.link.open': 'Öffnen', 'editor.link.edit': 'Ändern', 'editor.link.remove': 'Lösen', 'editor.link.removeWithText': 'Ganz weg',
};
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function open(html = '<p></p>', size = { width: 600, height: 400 }) {
  const page = await browser.newPage({ viewport: size });
  page.errors = [];
  page.on('pageerror', error => page.errors.push(error.message));
  await page.addInitScript(() => {
    window.messages = [];
    window.webkit = { messageHandlers: { host: { postMessage: m => window.messages.push(JSON.parse(JSON.stringify(m))) } } };
  });
  await page.goto('about:blank');
  await page.setContent(readFileSync(file, 'utf8'));
  await page.evaluate(([w, h]) => { window.editor.run('words', w); window.editor.set(h); window.editor.focus(); }, [WORDS, html]);
  await page.waitForFunction(() => document.activeElement?.classList.contains('tiptap'));
  return page;
}
const html = page => page.evaluate(() => { window.editor.get(1); return window.messages.at(-1).html; });
const told = (page, type) => page.evaluate(t => window.messages.filter(m => m.type === t), type);
const run = (page, command, args) => page.evaluate(([c, a]) => window.editor.run(c, a), [command, args]);
const rows = page => page.locator('.slash [role=option]').evaluateAll(all => all.map(e => e.querySelector('.words span').textContent));
const settle = page => page.waitForTimeout(600); // the undo history joins what comes within half a second

test('"/" lists the commands in the host\'s words; typing narrows them, arrows and Enter pick', async () => {
  const page = await open();
  await page.keyboard.type('/');
  assert.deepEqual(await rows(page), ['Emoji', 'Aufzählung', 'Nummern', 'Zitat', 'Code', 'Linie']);
  assert.equal(await page.locator('.slash').getAttribute('aria-label'), 'Einfügen');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator('.slash [aria-selected=true]').textContent(), 'AufzählungEine Liste');
  await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
  assert.match(await page.locator('.slash [aria-selected=true]').textContent(), /^Linie/);
  await page.keyboard.type('list');
  assert.deepEqual(await rows(page), ['Aufzählung', 'Nummern']);
  await page.keyboard.press('Enter');
  await page.keyboard.type('one');
  assert.match(await html(page), /<ul[^>]*><li[^>]*><p[^>]*>one<\/p><\/li><\/ul>/);
  assert.equal(await page.locator('.slash').count(), 0);
  assert.deepEqual(page.errors, []);
  await page.close();
});
test('a click picks a row and the keyboard stays in the text; an emoji is searched for', async () => {
  const page = await open();
  await page.keyboard.type('/');
  await page.locator('.slash [role=option]').first().click();
  assert.equal((await rows(page)).length, 30);
  await page.keyboard.type('rocket');
  assert.equal((await rows(page))[0], 'rocket');
  await page.keyboard.press('Tab');
  await page.keyboard.type('!');
  assert.match(await html(page), /<p[^>]*>🚀!<\/p>/);
  await page.close();
});
test('Escape and a press elsewhere close it without telling the host; not in "and/or", code or a link\'s path', async () => {
  const page = await open();
  await page.keyboard.type('/');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.slash').count(), 0);
  assert.equal((await told(page, 'escape')).length, 0);
  await page.keyboard.press('Escape');
  assert.equal((await told(page, 'escape')).length, 1);
  await page.keyboard.press('Backspace'); await page.keyboard.type('/');
  assert.equal(await page.locator('.slash').count(), 1);
  await page.mouse.click(500, 380);
  assert.equal(await page.locator('.slash').count(), 0);
  for (const words of ['and/or', 'https://example.com/a']) { await page.evaluate(() => window.editor.set('')); await page.keyboard.type(words); assert.equal(await page.locator('.slash').count(), 0); }
  await page.evaluate(() => window.editor.set('<pre><code>x</code></pre>')); await page.keyboard.type(' /');
  assert.equal(await page.locator('.slash').count(), 0);
  await page.close();
});
test('the menu stays inside a low page, over the line when there is no room under it', async () => {
  for (const [height, lines] of [[200, 1], [500, 16]]) {
    const page = await open('<p>x</p>'.repeat(lines), { width: 320, height });
    await page.keyboard.type(' /');
    const box = await page.locator('.slash').boundingBox();
    assert.ok(box.y >= 8 && box.y + box.height <= height - 7, JSON.stringify(box));
    assert.ok(box.x >= 8 && box.x + box.width <= 313);
    await page.close();
  }
});

const LINK = '<p>see <a href="https://example.com/a">the page</a> now</p>';
async function card(page, body = LINK) {
  await page.evaluate(h => window.editor.set(h), body);
  await page.mouse.move(5, 390);
  await page.locator('.tiptap a').hover();
  return page.locator('.card');
}
test('the card over a link: its address, open, and a way out', async () => {
  const page = await open();
  const box = await card(page);
  assert.equal(await box.locator('.address').textContent(), 'https://example.com/a');
  assert.deepEqual(await box.locator('button').allTextContents(), ['Öffnen', 'Ändern', 'Lösen', 'Ganz weg']);
  await box.locator('[data-link-action=open]').click();
  assert.deepEqual(await told(page, 'open'), [{ type: 'open', href: 'https://example.com/a' }]);
  await card(page);
  await page.mouse.move(5, 390); await page.waitForTimeout(450);
  assert.equal(await page.locator('.card').count(), 0);
  await card(page); await page.keyboard.press('Escape');
  assert.equal(await page.locator('.card').count(), 0);
  assert.equal((await told(page, 'escape')).length, 0);
  await page.close();
});
test('the card: edit selects the link for the host\'s form, remove keeps the text, the last one takes it away', async () => {
  const page = await open();
  await (await card(page)).locator('[data-link-action=edit]').click();
  assert.deepEqual(await told(page, 'editLink'), [{ type: 'editLink', href: 'https://example.com/a', text: 'the page' }]);
  assert.equal(await run(page, 'link', { href: 'example.org', text: 'that' }), true);
  assert.match(await html(page), /see <a[^>]*href="https:\/\/example.org"[^>]*>that<\/a> now/);
  await (await card(page)).locator('[data-link-action=remove]').click();
  assert.match(await html(page), /<p[^>]*>see the page now<\/p>/);
  await (await card(page)).locator('[data-link-action=removeWithText]').click();
  assert.match(await html(page), /<p[^>]*>see {2}now<\/p>/);
  await page.close();
});
test('no card over a link of an HTML signature, and a strange address cannot be opened', async () => {
  const page = await open();
  await page.evaluate(() => window.editor.set('<div data-mv-signature-html=""><a href="https://example.com">us</a></div>'));
  await page.locator('.tiptap a').hover();
  assert.equal(await page.locator('.card').count(), 0);
  const box = await card(page, '<p><a href="tel:123">call</a></p>');
  assert.equal(await box.locator('[data-link-action=open]').isDisabled(), true);
  await page.close();
});

const SIGNED = '<p>Hello</p><p></p><p>--</p><p>Rowan</p>';
test('insert: under the own text, in its place, at the caret; one Undo each, the signature stays', async () => {
  for (const [at, want] of [['end', /Hello.*New.*--.*Rowan/s], ['own', /^(?!.*Hello).*New.*--.*Rowan/s], ['caret', /New.*Two.*--.*Rowan/s]]) {
    const page = await open(SIGNED);
    const was = await html(page);
    await page.getByText('Hello').click(); await settle(page);
    assert.equal(await run(page, 'insert', { html: '<p>New</p><p>Two</p>', at }), true);
    assert.match(await html(page), want);
    assert.ok((await told(page, 'change')).length > 0);
    await run(page, 'undo');
    assert.equal(await html(page), was);
    await page.close();
  }
});
test('insert in place of the own text keeps its pictures; nothing odd gets in; a wrong place does nothing', async () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpA5QAAAABJRU5ErkJggg==';
  const page = await open(`<p>Hello</p><img src="${PNG}" alt="a.png"><p></p><p>--</p><p>Rowan</p>`);
  await run(page, 'insert', { html: '<p>New</p><script>window.pwned = 1</script>', at: 'own' });
  const now = await html(page);
  assert.match(now, /New.*a\.png.*--.*Rowan/s);
  assert.doesNotMatch(now, /Hello|script|pwned/);
  assert.equal(await run(page, 'insert', { html: 'x', at: 'nowhere' }), false);
  await page.close();
});
