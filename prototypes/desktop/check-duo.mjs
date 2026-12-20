// Run against a standalone or development build. Each run has an isolated profile.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = new URL(process.env.URL || 'http://127.0.0.1:5199/');
if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a loopback demo server.');
const browser = await chromium.launch();
const errors = [];
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  page.setDefaultTimeout(16000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.text().includes('bootstrap fallback')) errors.push(m.text());
  });
  const f = page.frameLocator('iframe[title=MailVault]');
  const action = (id) => f.getByTestId('duo-' + id);
  const sheet = f.locator('dialog.desk-sheet[open]');
  const list = f.locator('[data-mail-list]');
  const rows = f.locator('.ios-mail .ios-row');
  const start = async (device, query) => {
    await page.goto(new URL('mobile.html?device=fold-' + device + '&' + query, url).href);
    await action('compose').waitFor();
    await rows.first().waitFor({ state: 'attached' });
    if (query.includes('thread=')) await f.locator('.reader-thread-heading').waitFor();
  };
  const count = (n) =>
    f
      .getByTestId('email-list-count')
      .filter({ hasText: String(n) })
      .waitFor();
  const posture = async (name) => {
    await f.locator('.duo-rail').waitFor();
    const geometry = await f.locator('.duo-rail button').evaluateAll((buttons) =>
      buttons.map((el) => {
        const r = el.getBoundingClientRect();
        return [
          r.width,
          r.height,
          innerWidth - r.right,
          r.top,
          innerHeight - r.bottom,
          el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
        ];
      }),
    );
    assert.equal(geometry.length, 5, name);
    for (const [w, h, right, top, bottom, clickable] of geometry) {
      assert.ok(
        w === h && w >= 44 && right >= 8 && right <= 30 && top >= 0 && bottom >= 10 && clickable,
        name + ' ' + JSON.stringify(geometry),
      );
    }
  };
  await start('open', 'theme=dark&thread=launch&rotate=landscape');
  await posture('open landscape');
  await action('expand').click();
  await list.waitFor({ state: 'hidden' });
  await posture('open full screen');
  await action('expand').click();
  await list.waitFor();
  await page.locator('#rotate').click();
  await f.locator('html[data-fold=open]').waitFor();
  await posture('open portrait');
  await page.locator('button[data-device=fold-closed]').click();
  await f.locator('html[data-fold=closed]').waitFor();
  await posture('closed portrait');
  await page.locator('#rotate').click();
  await f.locator('html:not([data-rail])').waitFor();
  await posture('closed landscape');
  await action('expand').click();
  await rows.first().waitFor();
  await f.locator('.duo-folders').click();
  await f.locator('.compact-drawer').waitFor();
  await page.keyboard.press('Escape');
  await action('compose').click();
  await f.getByTestId('compose-main').waitFor();
  await start('closed', 'theme=dark&thread=launch');
  await action('reply').click();
  await sheet.locator('.reader-pick').filter({ hasText: 'Nell Okafor' }).click();
  await f.getByTestId('compose-main').waitFor();
  await f
    .getByTestId('compose-main')
    .filter({ hasText: /Nell|nell@/ })
    .waitFor();
  await start('open', 'theme=light&palette=stone&thread=launch');
  assert.equal(
    await f.locator('.mail-list').evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(255, 255, 255)',
  );
  await count(218);
  const choose = async (operation) => {
    await action(operation).click();
    const buttons = sheet.locator('.reader-pick');
    await buttons.filter({ hasText: 'Ana Brandt' }).click();
    await buttons.filter({ hasText: 'Nell Okafor' }).click();
    assert.equal(await sheet.locator('.reader-pick[aria-pressed=true]').count(), 2);
    await sheet.locator('.desk-primary').click();
  };
  await choose('delete');
  await sheet.locator('.reader-confirm').waitFor();
  assert.match(await sheet.innerText(), /Unchanged.*1 in Sent/);
  await sheet.locator('.reader-confirm').click();
  await count(216);
  await f.getByTestId('undo-toast-button').click();
  await count(218);
  await rows.filter({ hasText: 'Ana Brandt' }).first().click();
  await choose('move');
  await sheet.locator('.desk-row').filter({ hasText: 'Archive' }).first().click();
  await sheet.locator('.desk-primary').click();
  await count(216);
  await f.getByTestId('undo-toast-button').click();
  await count(218);
  await rows.filter({ hasText: 'Ana Brandt' }).first().click();
  await f.locator('.reader-thread-heading').filter({ hasText: '3 emails' }).waitFor();
  await start('open', 'profile=media&thread=mixed&theme=light');
  await action('move').click();
  await sheet.getByText('Select all', { exact: true }).click();
  assert.ok(await sheet.locator('.desk-primary').isDisabled());
  await sheet.locator('.reader-pick').filter({ hasText: 'Prime Cut Studio' }).first().click();
  assert.ok(await sheet.locator('.desk-primary').isEnabled());
  await sheet.locator('.desk-primary').click();
  await sheet.locator('.duo-context').filter({ hasText: 'Studio Accounts' }).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    'Both Duo screens and rotations, expand/restore, drawer, compose, targeted reply, two-message delete and move with Undo passed.',
  );
} finally {
  await browser.close();
}
