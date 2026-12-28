// npm run test:e2e:phone : the note about Premium on a phone whose plan is over, from the row in the
// inbox to Billing, over the real phone bundle. MV_SHOTS=<dir> keeps a picture of each step.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { servePhone } from './phoneServer.js';

const server = await servePhone();
let browser;
try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, deviceScaleFactor: process.env.MV_SHOTS ? 2 : 1, isMobile: true, hasTouch: true, locale: 'en-US' });
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // The engine's side (src-mobile-engine/src/lifecycle.rs, premium.rs): no subscription, the note due.
  await page.addInitScript(() => {
    let tauri;
    let rows = [{ id: 'free-nudge', kind: 'free-nudge', atMs: Date.now(), seen: false, dismissed: false }];
    Object.defineProperty(window, '__TAURI__', {
      configurable: true,
      get: () => tauri,
      set(value) {
        tauri = value;
        const { invoke } = value.core;
        value.core.invoke = async (command, args) => {
          const { method, params } = args || {};
          if (method === 'mobile.premium.status' || method === 'mobile.premium.refresh') return { premium: false, source: null, expiresMs: null };
          if (method === 'mobile.lifecycle.sync') return { rows };
          if (method === 'mobile.lifecycle.markSeen') { rows = rows.map((row) => ({ ...row, seen: true })); return { ok: true }; }
          if (method === 'mobile.lifecycle.dismiss') { rows = rows.filter((row) => row.id !== params.id); return { ok: true }; }
          return invoke(command, args);
        };
      },
    });
  });
  const shot = async (name) => { if (process.env.MV_SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${process.env.MV_SHOTS}/${name}.png` }); } };
  await page.goto(server.url);

  const row = page.getByTestId('lifecycle-pinned-row');
  await row.waitFor();
  assert.equal(await row.getAttribute('data-unread'), 'true');
  await shot('inbox');
  await row.click();
  const note = page.getByTestId('lifecycle-message');
  await note.waitFor();
  await shot('note-top');
  assert.equal(await note.evaluate((el) => el.scrollWidth - el.clientWidth), 0, 'the note fits the phone');
  // The app store sells Premium here: no website price, one way on.
  assert.equal(await page.getByTestId('lifecycle-offer').count(), 0);
  const words = await note.innerText();
  assert.doesNotMatch(words, /[$€£]|this computer/i);
  const button = page.getByTestId('lifecycle-open-billing');
  await button.scrollIntoViewIfNeeded();
  await shot('note-button');
  await button.click();
  await page.getByTestId('billing-lifecycle-toggle').waitFor();
  await shot('billing');
  assert.deepEqual(errors, []);
  console.log('phone Premium note: inbox, note and Billing');
} finally {
  await browser?.close();
  await server.close();
}
