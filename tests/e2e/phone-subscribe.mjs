// npm run test:e2e:phone : the phone without a subscription, over the real phone bundle: nothing but the
// subscribe screen, a login that finds no plan, then the free trial, which opens the app.
// MV_SHOTS=<dir> keeps a picture of each step.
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
  // The engine's side (src-mobile-engine/src/premium.rs): no subscription.
  await page.addInitScript(() => {
    let tauri;
    let premium = { premium: false, source: null, expiresMs: null };
    const yearly = 'com.mailvault.app.premium.yearly';
    const products = [
      { id: 'com.mailvault.app.premium.monthly', title: 'MailVault Premium Monthly', price: '€7.99', priceMicros: 7990000, currency: 'EUR', period: 'P1M' },
      { id: yearly, title: 'MailVault Premium Yearly', price: '€59.99', priceMicros: 59990000, currency: 'EUR', period: 'P1Y', introOffer: { price: '€0.00', period: 'P2W', paymentMode: 'freeTrial', periodCount: 1 } },
    ];
    Object.defineProperty(window, '__TAURI__', {
      configurable: true,
      get: () => tauri,
      set(value) {
        tauri = value;
        const { invoke } = value.core;
        value.core.invoke = async (command, args) => {
          const { method } = args || {};
          if (method === 'mobile.premium.webSignIn.start') return { ok: true, ref: 'K7Q2' };
          if (method === 'mobile.premium.webSignIn.wait') return { waiting: true };
          if (method === 'mobile.premium.webSignIn.verify') return premium;
          if (method === 'mobile.premium.status' || method === 'mobile.premium.refresh') return premium;
          if (command === 'mobile_store_products') return products;
          if (command === 'mobile_store_purchase') {
            premium = { premium: true, source: 'apple', expiresMs: Date.now() + 14 * 86_400_000, store: { productId: yearly, trial: true, autoRenew: true } };
            window.__MV_MOCK.emit('mobile.premium.changed', premium);
            return { status: 'purchased', platform: 'apple', productId: args.productId, premium: { premium: true, source: 'apple', expiresMs: premium.expiresMs } };
          }
          return invoke(command, args);
        };
      },
    });
  });
  const shot = async (name) => { if (process.env.MV_SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${process.env.MV_SHOTS}/${name}.png` }); } };
  await page.goto(server.url);

  const screen = page.getByTestId('subscribe-screen');
  await screen.waitFor();
  assert.equal(await page.locator('[data-mail-list], [data-testid^=onboarding]').count(), 0, 'nothing of the app');
  // The store's plans, its prices and the words a store asks for, all on the phone's width.
  await screen.getByTestId('plan-yearly').waitFor();
  assert.match(await screen.innerText(), /€59\.99/);
  assert.equal(await page.getByTestId('subscription-gate').evaluate((el) => el.scrollWidth - el.clientWidth), 0, 'the screen fits the phone');
  await shot('subscribe');
  await page.getByTestId('store-terms').scrollIntoViewIfNeeded();
  await shot('subscribe-terms');
  // Each feature: a link to its page on the website, its icon at the height of its title.
  const features = await screen.locator('[data-testid^=premium-feature-]').evaluateAll((rows) => rows.map((row) => {
    const middle = (el) => { const box = el.getBoundingClientRect(); return box.top + box.height / 2; };
    const link = row.querySelector('a');
    return { href: link.href, off: Math.abs(middle(row.querySelector('svg')) - middle(link)) };
  }));
  assert.ok(features.length > 8);
  for (const { href, off } of features) {
    assert.match(href, /^https:\/\/mailvaultapp\.com\/premium\/en\.html\?.*#premium-/);
    assert.ok(off < 1, `${href}: the icon is ${off}px off its title`);
  }

  // A login to an address with no plan says so, and opens nothing.
  const login = page.getByTestId('subscribe-login');
  await login.getByRole('textbox').fill('reader@example.test');
  await login.getByRole('button', { name: 'Email me a code' }).tap();
  await login.getByLabel('Code').fill('493817');
  // What the mail's page shows on another device before it logs this one in.
  await login.getByText('K7Q2').waitFor();
  await shot('login-code');
  await login.getByRole('button', { name: 'Log in' }).tap();
  await login.getByRole('alert').waitFor();
  await shot('login-no-plan');
  assert.equal(await page.locator('[data-mail-list]').count(), 0);

  await page.getByTestId('store-buy').tap();
  await page.locator('[data-mail-list]').waitFor();
  assert.equal(await screen.count(), 0);
  await shot('app');
  assert.deepEqual(errors, []);
  console.log('phone subscribe screen: plans, login and the free trial');
} finally {
  await browser?.close();
  await server.close();
}
