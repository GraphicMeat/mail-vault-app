// npm run test:e2e:phone : a long conversation on the phone. Only the messages near the screen are
// drawn (all of them held up the page, an open foldable's list beside it too), and a mail stays where
// a finger scrolled it: the page used to put itself back on the open message. A list beside it takes
// the finger: the reader's Close once lay over all of it, and a touch there closed the mail.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { servePhone } from './phoneServer.js';

const server = await servePhone('phoneThreadFixture.js');
const failures = [];
let browser;
try {
  browser = await chromium.launch();
  const check = async (name, size) => {
    const page = await browser.newPage({ viewport: size, screen: size, isMobile: true, hasTouch: true, locale: 'en-US' });
    page.setDefaultTimeout(20_000);
    await page.goto(server.url);
    await page.getByTestId('email-row').filter({ hasText: 'Long talk', has: page.getByTestId('thread-expand') }).first().click();
    const reader = page.locator('.thread-reader');
    const frame = reader.locator('iframe').first();
    await frame.waitFor();
    // Every body of the conversation has come in.
    await page.waitForFunction(() => window.asked.length > 60 && window.asked.length === window.answered);
    await page.waitForTimeout(500);
    const held = await page.evaluate(() => window.asked.length);
    const drawn = await reader.locator('[data-index]').count();
    // The reader itself scrolls on a phone, the list in it on a tablet.
    const top = () => reader.evaluate((el) => Math.round(Math.max(el.scrollTop, el.querySelector('.overflow-y-auto').scrollTop)));
    const start = await top();
    const box = await frame.boundingBox();
    const opened = await frame.evaluate((el) => {
      let pane = el.parentElement;
      while (getComputedStyle(pane).overflowY !== 'auto') pane = pane.parentElement;
      return Math.round(el.closest('[data-index]').getBoundingClientRect().top - pane.getBoundingClientRect().top);
    });

    // A finger on the mail itself: its frame gets the touch, this page only the scroll.
    const cdp = await page.context().newCDPSession(page);
    const x = box.x + box.width / 2;
    const touch = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    await touch('touchStart', size.height * 0.8);
    for (let step = 1; step <= 10; step++) {
      await touch('touchMove', size.height * (0.8 - 0.06 * step));
      await page.waitForTimeout(30);
    }
    // Until the page stands still: lifted on the move, it glides on.
    for (let was = NaN; was !== await top(); await page.waitForTimeout(300)) was = await top();
    await touch('touchEnd');
    for (let was = NaN; was !== await top(); await page.waitForTimeout(300)) was = await top();
    const scrolled = await top();
    // An image arrives further down the mail.
    await frame.evaluate((el) => {
      const late = el.contentDocument.createElement('div');
      late.style.height = '700px';
      el.contentDocument.body.append(late);
    });
    await page.waitForTimeout(500);
    const after = await top();
    console.log(`Phone thread ${name}`, JSON.stringify({ held, drawn, start, opened, scrolled, after }));
    if (drawn > 25) failures.push(`${name}: ${drawn} of ${held} messages are drawn at once`);
    if (Math.abs(opened) > 2) failures.push(`${name}: the open message is ${opened}px from the top`);
    if (scrolled - start < 300) failures.push(`${name}: the finger did not scroll the mail (${start} to ${scrolled})`);
    if (Math.abs(after - scrolled) > 2) failures.push(`${name}: the mail went from ${scrolled} to ${after} by itself`);
    const list = page.locator('[data-mail-list] .overflow-y-auto').first();
    if (await list.isVisible()) {
      const { x: left, width } = await list.boundingBox();
      const finger = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: left + width / 2, y }] });
      await finger('touchStart', size.height * 0.7);
      for (let step = 1; step <= 10; step++) await finger('touchMove', size.height * (0.7 - 0.03 * step));
      await finger('touchEnd');
      // Until it stands still: on a slow machine it glides on past the reset below, and the taps miss their rows.
      const at = () => list.evaluate((el) => el.scrollTop);
      for (let was = NaN; was !== await at(); await page.waitForTimeout(300)) was = await at();
      const moved = await at();
      if (moved < 100) failures.push(`${name}: the list did not follow the finger (${moved})`);
      if (!await reader.isVisible()) failures.push(`${name}: a finger on the list closed the conversation`);
      await list.evaluate((el) => { el.scrollTop = 0; });
      await page.waitForTimeout(300);
      // From the conversation, then from a single mail.
      for (const subject of ['Message 3', 'Message 5']) {
        const row = page.getByTestId('email-row').filter({ hasText: subject }).first();
        const spot = await row.boundingBox();
        await page.touchscreen.tap(spot.x + spot.width / 3, spot.y + spot.height / 2);
        await page.locator('[data-mail-reader]').getByText(subject).first().waitFor({ timeout: 3000 })
          .catch(() => failures.push(`${name}: a tap on ${subject} did not open it`));
      }
    }
    if (process.env.MV_SHOTS) await page.screenshot({ path: `${process.env.MV_SHOTS}/phone-thread-${name}.png` });
    await page.close();
  };
  // One at a time: a page in the background gets no finger.
  await check('phone', { width: 393, height: 852 });
  await check('duo-open', { width: 951, height: 669 });
  await check('tablet', { width: 1180, height: 820 });
  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  await server.close();
}
