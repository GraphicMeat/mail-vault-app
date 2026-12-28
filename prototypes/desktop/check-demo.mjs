// Run against an isolated browser preview. Playwright is a test dependency only.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = new URL(process.env.URL || 'http://127.0.0.1:5199/');
if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a loopback demo server.');
const browser = await chromium.launch();
const errors = [];
async function tab() {
  const p = await browser.newPage({
    viewport: { width: 1440, height: 932 },
    reducedMotion: 'reduce',
    locale: 'en-US',
    colorScheme: 'dark',
  });
  p.setDefaultTimeout(15000);
  p.on('pageerror', (err) => errors.push(err.message));
  p.on('console', (m) => {
    if (m.text().includes('bootstrap fallback')) errors.push(m.text());
  });
  return p;
}
async function blockers() {
  const p = await tab();
  const list = p.locator('.ios-mail .ios-row'),
    sheet = p.locator('dialog.desk-sheet'),
    bar = p.getByTestId('selection-action-bar');
  const click = (name) => p.getByRole('button', { name, exact: true }).first().click();
  const nav = async (query) => {
    await p.goto(new URL(query, url).href);
    await list.first().waitFor();
    await p.locator('.reader-thread-heading').first().waitFor();
    await p.waitForTimeout(500);
  };
  const filter = async (name) => {
    await sheet.getByText(name, { exact: true }).click();
    await sheet.locator('.desk-primary').click();
    await sheet.waitFor({ state: 'hidden' });
  };
  await nav('?panel=filters');
  await filter('With attachments');
  await click('Select messages');
  await list.first().click();
  assert.match(await list.first().innerText(), /1\/3/);
  await p.keyboard.press('Delete');
  const one = await sheet.innerText();
  assert.match(one, /1 email/);
  assert.match(one, /Ana Brandt/);
  assert.match(one, /Unchanged.*1 in Inbox.*1 in Sent/);
  assert.equal(await sheet.locator(':focus').innerText(), 'Cancel');
  await p.keyboard.press('Escape');
  await bar.locator('[data-quick-action=deleteServer]').first().click();
  assert.equal(await sheet.innerText(), one);
  await p.keyboard.press('Escape');
  await click('Done');
  for (const sender of ['Brand refresh — final direction', 'August statement — Prime Cut Studio']) {
    await p.keyboard.press('j');
    await p.locator('[data-mail-reader]').first().getByText(sender, { exact: false }).first().waitFor();
  }
  await nav('?theme=dark');
  await click('Select messages');
  await p
    .locator('.desk-edit-bar')
    .getByText(/^Select /)
    .click();
  await click('Filters and view');
  await filter('With attachments');
  await list.first().getByText('1/3', { exact: true }).first().waitFor();
  assert.match(await list.first().innerText(), /1\/3/);
  await p.keyboard.press('Backspace');
  assert.match(await sheet.innerText(), /9 emails/);
  await p.keyboard.press('Escape');
  await nav('?panel=search');
  await p.getByTestId('search-tags-button').click();
  await sheet.getByText('Proofs').click();
  await sheet.locator('.desk-primary').click();
  await p.locator('.desk-selected-terms').getByText('tag:Proofs').waitFor();
  await p.getByTestId('search-count').filter({ hasText: '2 matches' }).waitFor();
  const ids = () => list.evaluateAll((els) => els.map((el) => el.dataset.uid).sort());
  const expected = await ids();
  assert.deepEqual(expected, ['201', '203']);
  await click('Save view');
  await p.getByTestId('save-view-name').fill('Review proofs');
  await p.getByTestId('save-view-form').locator('[type=submit]').click();
  await p.locator('.mail-list').getByText('Review proofs', { exact: true }).first().waitFor();
  // The new view shows a skeleton until its rows load.
  await list.first().waitFor();
  assert.deepEqual(await ids(), expected);
  await p.evaluate(() => window.__MAILVAULT_DEMO__.flush());
  await nav('?theme=dark');
  await p.getByText('Review proofs', { exact: true }).first().click();
  // The sidebar reopens a tag-only view at its Inbox when it has Inbox mail.
  await p.getByTestId('mailbox-title').filter({ hasText: /^Review proofs - Inbox$/ }).waitFor();
  await p.waitForTimeout(350);
  await list.first().waitFor();
  assert.deepEqual(await ids(), expected);
  await nav('?theme=dark&thread=launch');
  const body = p.locator('[data-mail-reader] iframe').first().contentFrame().locator('body');
  await body.getByText('The hero is warmer').waitFor();
  const [background, foreground] = await body.evaluate(() => [
    getComputedStyle(document.body).backgroundColor,
    getComputedStyle(document.body).color,
  ]);
  // The reader follows the app background. Only its text is neutralized.
  const hostBackground = await p.evaluate(() => {
    const swatch = document.createElement('span');
    swatch.style.backgroundColor = 'var(--mail-bg)';
    document.body.append(swatch);
    const color = getComputedStyle(swatch).backgroundColor;
    swatch.remove();
    return color;
  });
  assert.equal(background, hostBackground);
  const rgb = foreground.match(/\d+/g).map(Number);
  assert(Math.max(...rgb) - Math.min(...rgb) <= 3, foreground);
  const reader = p.locator('.email-action-bar');
  const openAction = reader.locator('[data-quick-action=open]').first();
  if (await openAction.isVisible()) await openAction.click();
  else {
    await reader.locator('.quick-actions-trigger').first().click();
    await p.getByRole('menuitem', { name: 'Open', exact: true }).click();
  }
  await p.locator('.lab-window').waitFor();
  await p.close();
  console.log(
    'All six blocker checks passed, including review parity, target counts, search IDs and neutral reader.',
  );
}
async function search(device, landscape) {
  const p = await tab();
  const f = p.frameLocator('iframe[title="MailVault"]');
  const open = async (id) => f.getByTestId(id).click();
  const sheet = f.locator('dialog.desk-sheet');
  const done = () => sheet.locator('.desk-primary').click();
  const panel = f.locator('#mail-search-panel');
  const history = f.getByTestId('search-recent');
  const summary = f.getByTestId('search-count');
  const scene = new URL('mobile.html', url);
  scene.search = new URLSearchParams({
    device,
    panel: 'search',
    theme: landscape ? 'dark' : 'light',
    ...(landscape && { rotate: 'landscape' }),
  });
  await p.goto(scene.href);
  await f.locator('.ios-mail .ios-row').first().waitFor();
  await open('search-tags-button');
  await sheet.getByText('Proofs').click();
  await sheet.getByText('Travel').click();
  await done();
  await summary.waitFor();
  assert.equal(await panel.getByTestId('search-tag-remove').count(), 2);
  await panel.getByTestId('search-tag-remove').last().click();
  await summary.filter({ hasText: '2 matches' }).waitFor();
  await open('search-history-button');
  await sheet.locator('input').fill('Copen');
  await history.getByText('Copenhagen', { exact: true }).click();
  await summary.filter({ hasText: '2 matches' }).waitFor();
  assert.equal(await f.getByTestId('mail-search-input').inputValue(), 'Copenhagen');
  await open('search-clear');
  await open('search-filters-toggle');
  await sheet.getByText('From date').click();
  const available = sheet.locator('[data-day]:not([data-disabled]):visible');
  await available.first().click();
  await available.last().click();
  await done();
  await summary.waitFor();
  const range = panel.locator('.desk-search-active .chip-line-fit > button');
  await range.waitFor();
  await open('search-filters-toggle');
  await sheet.getByText('Reset', { exact: true }).click();
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await range.waitFor({ state: 'hidden' });
  await summary.waitFor({ state: 'hidden' });
  assert(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  if (device === 'desktop') {
    const input = f.getByTestId('mail-search-input');
    await input.fill('the');
    await summary.waitFor();
    const count = await summary.innerText();
    const list = f.locator('.mail-list .overflow-y-auto').filter({ has: f.getByTestId('email-row') }).last();
    const before = await list.boundingBox();
    await p.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
    await p.mouse.wheel(0, 150);
    await p.waitForTimeout(300);
    assert.ok(await list.evaluate((node) => node.scrollTop) > 0);
    assert.deepEqual(await list.boundingBox(), before, 'the search bar moved with the results');
    assert.equal(await input.inputValue(), 'the');
    assert.equal(await summary.innerText(), count);
  }
  console.log(device, landscape ? 'landscape' : 'portrait', 'search sheets, query and calendar passed');
  await p.close();
}
async function platforms() {
  const pages = readFileSync(new URL('./audit/Pages.csv', import.meta.url), 'utf8')
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.split(',')[2]);
  assert.equal(pages.length, 24);
  const devices = ['desktop', 'iphone', 'ipad', 'fold-open', 'fold-closed'];
  await Promise.all(
    devices.map(async (device, i) => {
      const p = await tab();
      const f = p.frameLocator('iframe[title="MailVault"]');
      for (const [j, key] of pages.entries()) {
        const u =
          'mobile.html?device=' +
          device +
          '&theme=' +
          ((i + j) % 2 ? 'light' : 'dark') +
          (j % 2 ? '&rotate=landscape' : '') +
          '&settings=' +
          key;
        await p.goto(new URL(u, url).href);
        const box = f.locator('.settings-window');
        await box.waitFor();
        await f.getByTestId('settings-content').waitFor();
        await p.waitForTimeout(350);
        const state = await box.evaluate((el) => ({
          text: el.innerText,
          width: el.getBoundingClientRect().width,
          available: innerWidth,
          phone: window.__MV_PHONE__,
        }));
        assert.equal(state.phone, device !== 'desktop');
        assert(state.width <= state.available + 2, device + ' ' + key);
        assert(state.text.length > 20);
        assert.doesNotMatch(
          state.text,
          /something went wrong|unexpected error|invalid hook|cannot read properties|could not load settings/i,
        );
        if (
          device !== 'desktop' &&
          ['backup', 'cleanup', 'migration', 'time-capsule', 'portable'].includes(key)
        )
          assert.match(state.text, /available in MailVault on desktop/);
      }
      console.log(device, pages.length, 'settings destinations opened');
      await p.close();
    }),
  );
}
try {
  await blockers();
  if (process.argv.includes('--search')) {
    for (const landscape of [false, true]) {
      const platforms = ['iphone', 'ipad', 'fold-open', 'fold-closed'];
      if (!landscape) platforms.unshift('desktop');
      await Promise.all(platforms.map((device) => search(device, landscape)));
    }
  }
  if (process.argv.includes('--devices')) await platforms();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
