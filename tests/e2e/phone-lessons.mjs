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
  await shot('inbox-after');
  assert.deepEqual(errors, []);
  console.log('Phone lessons passed');
} finally {
  await browser?.close();
  await server.close();
}
