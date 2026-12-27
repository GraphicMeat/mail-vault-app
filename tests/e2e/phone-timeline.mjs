// npm run test:e2e:phone : a finger dragged along the list's timeline moves the list through the months.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { servePhone } from './phoneServer.js';

const server = await servePhone();
let browser;
try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, locale: 'en-US' });
  page.setDefaultTimeout(20_000);
  // The fixture's inbox, three mails a day over eight months, with the timeline on.
  await page.addInitScript(() => {
    let tauri;
    Object.defineProperty(window, '__TAURI__', {
      configurable: true,
      get: () => tauri,
      set(value) {
        tauri = value;
        const { invoke } = value.core;
        value.core.invoke = async (command, args) => {
          const reply = await invoke(command, args);
          if (args?.method === 'mobile.prefs.get') return { ...reply, sharedSettings: { ...reply?.sharedSettings, listTimelineVisible: true } };
          if (args?.method !== 'mobile.messages.page' || !reply.rows.length) return reply;
          const total = 720;
          const rows = Array.from({ length: total }, (_, n) => ({ ...reply.rows[0], uid: total - n, subject: `Message ${n}`,
            dateMs: Date.UTC(2026, 7, 28, 12) - n * 8 * 3_600_000, threadCount: 1, threadUids: [total - n] }));
          return { ...reply, rows, total, nextCursor: null };
        };
      },
    });
  });
  await page.goto(server.url);
  const rail = page.getByTestId('date-scrubber-rail');
  await rail.waitFor();
  const box = await rail.boundingBox();
  const list = page.locator('.mail-list-with-timeline');
  const top = () => list.evaluate((el) => el.scrollTop);
  const month = async () => (await page.getByTestId('date-scrubber-pill').textContent()).trim();
  const first = await month();

  const cdp = await page.context().newCDPSession(page);
  const touch = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: box.x + box.width - 8, y }] });
  const seen = [];
  // Down the rail, a finger's way: no hover comes before the touch.
  await touch('touchStart', box.y + 10);
  for (let step = 1; step <= 10; step++) {
    await touch('touchMove', box.y + 10 + (box.height - 20) * step / 10);
    await page.waitForTimeout(60);
    seen.push(await top());
  }
  if (process.env.MV_SHOTS) await page.screenshot({ path: `${process.env.MV_SHOTS}/phone-timeline.png` });
  await touch('touchEnd');
  await page.waitForTimeout(300);
  const end = { top: await top(), month: await month() };
  console.log('Phone timeline', JSON.stringify({ first, seen, end }));
  assert.ok(seen.every((y, i) => !i || y >= seen[i - 1]), 'The list went back up: ' + seen);
  assert.ok(end.top > 20_000, 'The timeline did not move the list: ' + end.top);
  assert.notEqual(end.month, first);

  // The mail beside it still scrolls under the finger.
  const at = await top();
  const mail = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: 250, y }] });
  await mail('touchStart', 300);
  for (let y = 320; y <= 600; y += 20) await mail('touchMove', y);
  await mail('touchEnd');
  assert.ok(await top() < at - 100, 'The list no longer scrolls');
} finally {
  await browser?.close();
  await server.close();
}
