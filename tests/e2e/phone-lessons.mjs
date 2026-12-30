// npm run test:e2e:phone : the onboarding lessons on the phone, from the row in the inbox through
// every lesson to the quiz, over the real phone bundle. MV_SHOTS=<dir> keeps a picture of each.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { servePhone } from './phoneServer.js';

const LESSONS = 21;
const server = await servePhone();
let browser;
try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, deviceScaleFactor: process.env.MV_SHOTS ? 2 : 1, isMobile: true, hasTouch: true, locale: 'en-US' });
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // The engine's side (src-mobile-engine/src/lifecycle.rs): lesson 1 once a day has passed since
  // the start the page sends, any lesson when it is picked.
  await page.addInitScript(() => {
    let tauri;
    const rows = [];
    const deliver = (n) => {
      const id = `tip:${n}`;
      if (!rows.some((row) => row.id === id)) rows.unshift({ id, kind: 'tip', atMs: Date.now(), seen: false, dismissed: false, picked: true });
      return id;
    };
    Object.defineProperty(window, '__TAURI__', {
      configurable: true,
      get: () => tauri,
      set(value) {
        tauri = value;
        const { invoke } = value.core;
        value.core.invoke = async (command, args) => {
          const { method, params } = args || {};
          if (method === 'mobile.lifecycle.sync') {
            window.lifecycleState = params.state;
            if (params.state.tips && params.state.tipsStartedAt && Date.now() - params.state.tipsStartedAt >= 86_400_000) deliver(1);
            return { rows: rows.map((row) => ({ ...row })) };
          }
          if (method === 'mobile.lifecycle.deliverTip') return { id: deliver(params.n), rows: rows.map((row) => ({ ...row })) };
          if (method === 'mobile.lifecycle.markSeen') {
            for (const row of rows) if (row.id === params.id) row.seen = true;
            return { rows: rows.map((row) => ({ ...row })) };
          }
          // The sidebar's order, as a code from the computer brings it: another account than the one
          // the app opens on is on top.
          if (method === 'mobile.prefs.get') return { ...(await invoke(command, args)), accountOrder: ['a3', 'a1'] };
          return invoke(command, args);
        };
      },
    });
  });
  const shot = async (name) => { if (process.env.MV_SHOTS) await page.screenshot({ path: `${process.env.MV_SHOTS}/${name}.png` }); };
  await page.goto(server.url);

  // Accounts already on the phone: the first lesson is in the inbox, a mail among the mail.
  const row = page.getByTestId('lifecycle-list-row').first();
  await row.waitFor();
  await shot('inbox');
  assert.equal(await page.evaluate(() => window.lifecycleState.tipsReady), LESSONS);
  await row.click();
  const lesson = page.getByTestId('lifecycle-message');
  await lesson.waitFor();

  const wide = [];
  for (let n = 1; n <= LESSONS; n++) {
    await page.getByText(`Tip ${n} of ${LESSONS}`, { exact: true }).waitFor();
    await page.waitForTimeout(400);
    const over = await lesson.evaluate((el) => ({
      scroll: el.scrollWidth - el.clientWidth,
      out: [...el.querySelectorAll('button, p, h2, h3, li, input')].filter((x) => {
        const r = x.getBoundingClientRect();
        if (!r.width || r.right <= innerWidth + 1) return false;
        for (let p = x.parentElement; p && p !== el; p = p.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) return false;
        return true;
      }).map((x) => x.textContent.slice(0, 40)),
    }));
    if (over.scroll > 0 || over.out.length) wide.push({ n, ...over });
    if (process.env.MV_SHOTS) {
      const height = await lesson.evaluate((el) => el.scrollHeight);
      await page.setViewportSize({ width: 393, height: Math.min(6000, height + 200) });
      await page.waitForTimeout(150);
      await shot(`lesson-${String(n).padStart(2, '0')}`);
      await page.setViewportSize({ width: 393, height: 852 });
    }
    if (n < LESSONS) {
      await page.getByTestId('tip-tomorrow-link').click();
      const leave = page.getByTestId('lesson-leave-go');
      await Promise.race([leave.waitFor().catch(() => {}), page.getByText(`Tip ${n + 1} of ${LESSONS}`, { exact: true }).waitFor().catch(() => {})]);
      if (await leave.isVisible()) await leave.click();
    }
  }
  assert.deepEqual(wide, [], 'Lessons wider than the screen');

  await page.getByTestId('tip-quiz').click();
  await page.getByText('Question 1 of 5').waitFor();
  await shot('quiz');
  // Back takes the quiz, then the lesson, away to the list.
  await page.locator('.compact-actions, [data-mail-reader]').first().waitFor();
  await page.getByTestId('lifecycle-message-close').click();
  await lesson.waitFor({ state: 'detached' });
  await page.getByTestId('email-row').first().waitFor();
  // One thread, as on the desktop: a count, and an arrow that folds and unfolds its lessons.
  const thread = page.getByTestId('lifecycle-list-row').first();
  const arrow = thread.getByTestId('thread-expand');
  const members = page.getByTestId('lesson-thread-item');
  assert.equal(await thread.getByTestId('lifecycle-thread-count').innerText(), String(LESSONS));
  assert.equal(await arrow.getAttribute('aria-expanded'), 'true');
  assert.ok(await members.count() > 1);
  await shot('inbox-unfolded');
  await arrow.tap();
  await members.first().waitFor({ state: 'detached' });
  // It reads as the mail rows under it: the text starts, and the arrow stands, where theirs do.
  const place = await page.evaluate(() => {
    const at = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2, right: r.right }; };
    const lesson = document.querySelector('[data-testid=lifecycle-list-row]');
    const face = document.querySelector('.ios-row .ios-face');
    const [a, b] = [lesson, face].map((el) => el.getBoundingClientRect().y);
    const from = lesson.querySelector('.truncate'), sender = face.querySelector('.ios-sender');
    const arrow = lesson.querySelector('[data-testid=thread-expand] svg'), theirs = face.querySelector('.ios-date ~ :is(svg, button)');
    return { x: at(from).x - at(sender).x, y: at(from).y - a - (at(sender).y - b), arrow: at(arrow).right - at(theirs).right, arrowY: at(arrow).y - at(from).y,
      size: getComputedStyle(from).fontSize === getComputedStyle(sender).fontSize };
  });
  assert.ok(Math.abs(place.x) <= 2 && Math.abs(place.y) <= 4 && Math.abs(place.arrow) <= 5 && Math.abs(place.arrowY) <= 2 && place.size, JSON.stringify(place));
  // The open lesson's mark is as wide as a mail's, and picking mail moves no text: the circle stands
  // where the unread dot was, in line with the lessons.
  await arrow.tap();
  await members.first().waitFor();
  const wideAs = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return [r.left, r.right]; });
  assert.deepEqual(await wideAs(members.first()), await wideAs(page.locator('.ios-face').first()), 'a lesson row spans the list');
  await arrow.tap();
  await members.first().waitFor({ state: 'detached' });
  const textAt = () => page.locator('.ios-row').first().getByTestId('row-sender').evaluate((el) => el.getBoundingClientRect().left);
  const before = await textAt();
  await page.locator('.desk-list-tools button[aria-label="Select messages"]').tap();
  const circle = page.locator('.ios-face > .ios-check').first();
  await circle.waitFor();
  await page.waitForTimeout(400);
  assert.equal(await textAt(), before, 'picking mail moves its text');
  assert.ok(await circle.evaluate((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right; }) <= before + 1, 'the circle is clear of the text');
  await shot('inbox-selecting');
  await page.locator('.desk-edit-bar button:has-text("Done")').tap();
  await circle.waitFor({ state: 'detached' });
  // Swiped away as a mail is: the swipe opens Delete, a full one deletes. Real touches.
  const cdp = await page.context().newCDPSession(page);
  const swipe = async (target, by) => {
    const box = await target.boundingBox();
    const y = box.y + 20;
    const touch = (type, x) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    await touch('touchStart', 370);
    for (let i = 1; i <= 10; i++) { await touch('touchMove', 370 - (by * i) / 10); await page.waitForTimeout(16); }
    await touch('touchEnd');
    await page.waitForTimeout(700);
  };
  await swipe(thread, 160);
  assert.equal(await lesson.count(), 0, 'a swipe opens no lesson');
  await shot('inbox-swiped');
  assert.ok((await thread.getByTestId('note-swipe-left').boundingBox()).width > 90);
  await page.getByTestId('email-row').first().getByTestId('row-sender').tap();
  await page.waitForTimeout(500);
  if (await page.locator('[data-testid=close-viewer]').isVisible()) await page.locator('[data-testid=close-viewer]').tap();
  await arrow.tap();
  await members.first().waitFor();
  await swipe(members.first(), 350);
  assert.equal(await thread.getByTestId('lifecycle-thread-count').innerText(), String(LESSONS - 1), 'one lesson of the thread is gone');
  await arrow.tap();
  await swipe(thread, 350);
  assert.equal(await thread.count(), 0, 'the whole thread is gone');
  await shot('inbox-after');
  assert.deepEqual(errors, []);
  console.log('Phone lessons passed');
} finally {
  await browser?.close();
  await server.close();
}
