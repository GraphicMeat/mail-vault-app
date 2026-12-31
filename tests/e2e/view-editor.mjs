// The view editor's word boxes in a real browser, desktop and phone: the list
// under a box fits its text, and words and the OR are carried between boxes by
// mouse and by finger. jsdom has no layout, and React Aria's native drag never
// drops in the app's web views, so only a real pointer proves either.
// `node tests/e2e/view-editor.mjs [chromium|webkit]`; SHOTS=<dir> keeps pictures.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as playwright from 'playwright';
import { build, preview } from 'vite';

const engine = process.argv[2] || 'chromium';
const outDir = process.env.MV_PREVIEW_DIST || (await mkdtemp(join(tmpdir(), 'mailvault-views-')));
const LONG = `notifications-${'x'.repeat(90)}@reply.github.example`;
let server, browser;
const failures = [];
const check = async (name, run) => {
  try { await run(); console.log('ok  ', name); } catch (e) { failures.push(name); console.error('FAIL', name, '\n    ', e.message.split('\n').slice(0, 14).join('\n     ')); }
};
try {
  if (!process.env.MV_PREVIEW_DIST)
    await build({ configFile: 'prototypes/desktop/vite.config.mjs', logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const base = server.resolvedUrls.local[0];
  browser = await playwright[engine].launch();
  for (const width of [1280, 375]) {
    const phone = width < 700;
    const at = (name) => `${name}, ${width}px`;
    const page = await browser.newPage({ locale: 'en-US', viewport: { width, height: 812 }, hasTouch: phone, reducedMotion: 'reduce' });
    page.setDefaultTimeout(8000);
    await page.goto(new URL('index.html?settings=views', base).href);
    await page.getByTestId('views-row-demo-invoices').click();
    const box = page.getByTestId('view-sender');
    await box.waitFor();
    const words = (prefix) => page.evaluate((p) => [...document.querySelectorAll(`[data-testid^="${p}-group-"]`)]
      .map((g) => [...g.querySelectorAll('.view-query-key')].map((k) => k.innerText.trim())), prefix);
    const shot = (name) => (process.env.SHOTS ? page.screenshot({ path: join(process.env.SHOTS, `${name}-${width}.png`) }) : null);

    await check(at('the sender list fits its text'), async () => {
      await box.scrollIntoViewIfNeeded();
      // React Aria closes an open list when its box scrolls.
      await page.waitForTimeout(300);
      await box.click();
      await box.pressSequentially('a');
      // The list of the last text goes before the new one comes.
      await page.waitForTimeout(800);
      const options = page.getByRole('option');
      await options.first().waitFor();
      await shot('sender-list');
      const sizes = await options.first().evaluate((row, long) => {
        // The longest address there is, in the place of the first one shown.
        const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        const texts = [];
        while (walk.nextNode()) if (walk.currentNode.data.trim()) texts.push(walk.currentNode);
        const count = texts.at(-1).data.match(/[\d,]+$/)?.[0];
        texts[0].data = long;
        if (texts.length > 2) texts[1].data = long;
        const list = row.closest('.review-popover');
        const frame = list.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(texts.at(-1));
        const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        return { rows: [...list.querySelectorAll('[role=option]')].map((r) => [r.scrollWidth, r.clientWidth]),
          list: [list.scrollWidth, list.clientWidth], frame: [frame.left, frame.right, frame.bottom], lines, count, texts: texts.length,
          countRight: range.getBoundingClientRect().right, height: innerHeight, width: innerWidth };
      }, LONG);
      for (const [scroll, client] of [...sizes.rows, sizes.list]) assert.ok(scroll <= client, `scrolls sideways: ${JSON.stringify(sizes)}`);
      assert.ok(sizes.frame[0] >= 0 && sizes.frame[1] <= sizes.width && sizes.frame[2] <= sizes.height, `outside the window: ${JSON.stringify(sizes)}`);
      assert.equal(sizes.lines, 1, `the count wraps: ${JSON.stringify(sizes)}`);
      assert.ok(sizes.countRight <= sizes.frame[1], `the count is cut: ${JSON.stringify(sizes)}`);
      await shot('sender-list-long');
      await page.keyboard.press('Escape');
      await box.fill('');
    });

    const query = page.getByTestId('view-query');
    const type = async (text) => { await query.fill(text); await query.press('Enter'); await query.blur(); };
    const grip = (word) => page.locator('.view-query-key', { hasText: word }).first();
    // Mouse on the desktop; on the phone a finger, which is the engine's own touch input.
    const carry = async (from, to, end = true) => {
      await from.scrollIntoViewIfNeeded();
      const a = await from.boundingBox(), b = await to.boundingBox();
      const start = { x: a.x + Math.min(14, a.width / 2), y: a.y + a.height / 2 }, stop = { x: b.x + 6, y: b.y + b.height / 2 };
      const path = [1, 2, 3, 4, 5, 6].map((n) => ({ x: start.x + ((stop.x - start.x) * n) / 6, y: start.y + ((stop.y - start.y) * n) / 6 }));
      if (phone && engine === 'chromium') {
        const cdp = await page.context().newCDPSession(page);
        const send = (kind, p) => cdp.send('Input.dispatchTouchEvent', { type: kind, touchPoints: p ? [p] : [] });
        await send('touchStart', start);
        for (const p of path) await send('touchMove', p);
        if (end) await send('touchEnd');
        return () => send('touchEnd');
      }
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      for (const p of path) await page.mouse.move(p.x, p.y);
      if (end) await page.mouse.up();
      return () => page.mouse.up();
    };
    const or = page.getByTestId('view-query-or');
    await type('aa1 && bb2 && cc3');
    const before = await words('view-query');
    const last = before.at(-1);

    await check(at('OR carried onto a word splits its box there'), async () => {
      const drop = await carry(or, grip('bb2'), false);
      await page.getByTestId('view-query-ghost').waitFor();
      await shot('or-drag');
      await drop();
      const now = await words('view-query');
      const i = last.indexOf('bb2');
      assert.deepEqual(now, [...before.slice(0, -1), last.slice(0, i), last.slice(i)]);
    });
    await check(at('a word carried between boxes moves there'), async () => {
      assert.ok((await words('view-query')).some((g) => g.includes('cc3') && !g.includes('aa1')), 'the words share a box already');
      await carry(grip('cc3'), grip('aa1'));
      const now = await words('view-query');
      assert.ok(now.some((g) => g.includes('cc3') && g.includes('aa1')), JSON.stringify(now));
    });
    await check(at('OR carried between two words splits there'), async () => {
      const group = page.locator('.view-query-group', { hasText: 'aa1' }).first();
      const now = await words('view-query');
      await carry(or, group.locator('.view-query-and').first());
      assert.equal((await words('view-query')).length, now.length + 1);
      assert.ok((await words('view-query')).every((g) => g.length), JSON.stringify(await words('view-query')));
    });
    await check(at('OR pressed starts one empty box'), async () => {
      const now = await words('view-query');
      if (phone) await or.locator('button').tap(); else await or.locator('button').click();
      // A tap is a press only once its click has come, some 80 ms after the finger is up.
      await page.getByTestId(`view-query-group-${now.length}`).waitFor();
      assert.deepEqual(await words('view-query'), [...now, []]);
    });
    await check(at('OR says what it does'), async () => {
      if (phone) {
        // No hover on a phone: the text under each field says it.
        for (const field of ['view-query-hint', 'view-sender-hint']) assert.match(await page.locator(`#${field}`).innerText(), /drag/i);
        return;
      }
      await page.mouse.move(2, 2);
      await or.locator('button').hover();
      const tip = page.getByRole('tooltip');
      await tip.waitFor();
      assert.match(await tip.innerText(), /new group.*drag/i);
      await shot('or-tooltip');
      const [hint, pill] = await Promise.all([tip.boundingBox(), or.boundingBox()]);
      assert.ok(hint.y + hint.height <= pill.y || hint.y >= pill.y + pill.height, `the hint covers OR: ${JSON.stringify([hint, pill])}`);
      await page.mouse.move(2, 2);
      await tip.waitFor({ state: 'hidden' });
      await query.focus();
      for (let n = 0; n < 4 && !(await tip.isVisible()); n += 1) { await page.keyboard.press('Tab'); await page.waitForTimeout(400); }
      assert.ok(await or.locator('button').evaluate((b) => b === document.activeElement), 'the OR has no keyboard focus');
      assert.ok(await tip.isVisible(), 'no explanation on focus');
    });

    // A view listed the mails of a conversation as rows of their own, and your reply not at all.
    await check(at('a view shows a conversation as one row that unfolds to your reply'), async () => {
      await page.goto(new URL('index.html', base).href);
      const view = page.getByTestId('view-row-demo-invoices');
      if (phone) await page.getByRole('button', { name: 'Folders', exact: true }).click();
      await view.click();
      await page.getByTestId('mailbox-title').filter({ hasText: 'Invoices' }).waitFor();
      const thread = page.locator('[data-thread-count="2"]', { hasText: 'Invoice 0119' }).first();
      await thread.waitFor();
      await thread.getByTestId('thread-expand').click();
      await page.locator('[data-member]', { hasText: 'To: Dario Vella' }).waitFor();
      await shot('view-thread');
    });
    await page.close();
  }
} finally {
  await browser?.close();
  await server?.close();
  if (!process.env.MV_PREVIEW_DIST) await rm(outDir, { recursive: true, force: true });
}
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1); }
