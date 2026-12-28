import { build as bundle } from 'esbuild';
import { build, preview } from 'vite';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { assertReaderActions, pageExecutor, pageShots } from './readerActions.js';

const fixture = await bundle({
  entryPoints: ['tests/e2e/desktopFixture.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  write: false,
  define: { 'import.meta.env': '{}' },
});
const outDir = process.env.MV_DESKTOP_DIST || (await mkdtemp(join(tmpdir(), 'mailvault-desktop-')));
let server, browser;
try {
  if (!process.env.MV_DESKTOP_DIST)
    await build({
      configFile: 'vite.config.js',
      logLevel: 'error',
      build: { outDir },
      plugins: [
        {
          name: 'desktop-e2e',
          transformIndexHtml: {
            order: 'pre',
            handler: (html) =>
              html.replace(
                '</body>',
                '<script type="module">window.loadSettingsStore = () => import("/src/stores/settingsStore.js");' +
                  'window.loadStore = { focus: () => import("/src/stores/focusStore.js"), mail: () => import("/src/stores/mailStore.js"), view: () => import("/src/stores/viewStore.js") };</script></body>',
              ),
          },
        },
      ],
    });
  server = await preview({ configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const url = new URL('app.html', server.resolvedUrls.local[0]);
  browser = await chromium.launch();
  const page = await browser.newPage({
    locale: 'en-US',
    viewport: { width: 1440, height: 960 },
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(9500);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (process.env.MV_TRACE && ['error', 'warning'].includes(m.type())) console.log(m.text().slice(0, 170));
  });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  await page.addInitScript({ content: fixture.outputFiles[0].text });
  try {
    await page.goto(url.href);
    const rows = page.getByTestId('email-row');
    const list = page.locator('.mail-list');
    const button = (name) => list.getByRole('button', { name, exact: true });
    const artwork = rows.filter({ hasText: 'Rack & Rind — launch campaign, round three' });
    const booking = rows.filter({ hasText: 'Saturday, 20:00 — the usual table' });
    await booking.waitFor();
    await artwork.click();
    await page.locator('[data-mail-reader]').filter({ hasText: 'Ana Brandt' }).first().waitFor();
    // A selection across the message never paints the body's frame; text inside it still selects.
    await page.frameLocator('[data-mail-reader] iframe').first().locator('body :text("hero")').first().waitFor();
    assert.deepEqual(await page.evaluate(() => {
      const frame = document.querySelector('[data-mail-reader] iframe');
      const inner = frame.contentDocument;
      inner.getSelection().selectAllChildren(inner.body);
      const text = inner.getSelection().toString().trim();
      inner.getSelection().removeAllRanges();
      return { frame: getComputedStyle(frame).userSelect, text: text.length > 0 };
    }), { frame: 'none', text: true });
    // A prebuilt app (MV_DESKTOP_DIST) has no way in to its settings.
    if (!process.env.MV_DESKTOP_DIST) {
      await page.evaluate(async () => {
        window.__SETTINGS_STORE__ = (await window.loadSettingsStore()).useSettingsStore;
      });
      for (const width of [1440, 900]) {
        await page.setViewportSize({ width, height: 960 });
        console.log(
          'Reader actions',
          width,
          await assertReaderActions(pageExecutor(page), { ...pageShots(page, `desktop-${width}`), roomy: width > 1000 }),
        );
      }
      await page.setViewportSize({ width: 1440, height: 960 });
      // The search field takes the folder tabs' place. The rows only move down as it opens and up as
      // it closes, never past the place where they start or stop.
      const layout = await page.evaluate(() => {
        const { sidebarFolders } = window.__SETTINGS_STORE__.getState();
        window.__SETTINGS_STORE__.setState({ sidebarFolders: 'tabs' });
        return sidebarFolders;
      });
      await list.getByTestId('folder-tabs').waitFor();
      const rowTops = (control) => page.evaluate((id) => new Promise((done) => {
        const tops = [];
        const start = performance.now();
        const watch = () => {
          const row = document.querySelector('[data-testid=email-row]');
          if (row) tops.push(Math.round(row.getBoundingClientRect().top));
          if (performance.now() - start < 900) requestAnimationFrame(watch);
          else done(tops);
        };
        watch();
        document.querySelector(`[data-testid=${id}]`).click();
      }), control);
      for (const query of ['', 'table']) {
        const open = await rowTops('mail-search-toggle');
        assert.ok(Math.min(...open) >= open[0] - 1, 'rows jumped as search opened ' + open);
        if (query) {
          await page.getByTestId('mail-search-input').fill(query);
          await list.getByTestId('folder-tabs').waitFor({ state: 'detached' });
        }
        const close = await rowTops('search-cancel');
        assert.ok(Math.min(...close) >= close.at(-1) - 1, 'rows jumped as search closed ' + close);
        assert.equal(close.at(-1), open[0], 'the list did not return to its place');
      }
      await page.evaluate((sidebarFolders) => window.__SETTINGS_STORE__.setState({ sidebarFolders }), layout);
    }
    await page.getByTestId('mail-search-toggle').click();
    await page.getByTestId('search-tags-button').click();
    const sheet = page.locator('dialog.desk-sheet');
    await sheet.waitFor();
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
    await page.getByTestId('mail-search-toggle').click();

    // The artwork has a PDF. The booking in a different inbox has no attachments.
    // Check actual row membership, then clear the filter to recover the booking.
    await button('Filters and view').click();
    const attachments = sheet.getByRole('switch', { name: 'With attachments' });
    await attachments.click();
    assert.equal(await attachments.getAttribute('aria-checked'), 'true');
    const show = sheet.getByRole('button', { name: /^Show \d+ emails$/ });
    const matches = Number((await show.innerText()).match(/\d+/)[0]);
    await show.click();
    await sheet.waitFor({ state: 'hidden' });
    await list.getByText(new RegExp(`^${matches} of \\d+ emails$`)).waitFor();
    await artwork.waitFor();
    await booking.waitFor({ state: 'hidden' });
    await button('Clear Attachments').click();
    await booking.waitFor();

    // Compare the date sheet's preview with the applied email count. Two
    // messages in the artwork conversation should be selected as one row.
    await button('Select messages').click();
    await button('By date').click();
    await sheet.getByRole('button', { name: 'Recent', exact: true }).click();
    const week = sheet.getByRole('button', { name: /^Last 7 days/ });
    const count = Number((await week.innerText()).match(/(\d+) emails/)[1]);
    assert.ok(count >= 2);
    await week.click();
    await sheet.getByRole('button', { name: `Select ${count} emails`, exact: true }).click();
    await sheet.waitFor({ state: 'hidden' });
    const bar = page.getByTestId('selection-action-bar');
    await bar.filter({ hasText: new RegExp(`^${count} selected\\b`) }).waitFor();
    assert.equal(await artwork.getAttribute('aria-selected'), 'true');
    assert.match(await artwork.getAttribute('aria-label'), /2 of 2 selected/);
    await bar.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await bar.waitFor({ state: 'hidden' });
    assert.notEqual(await artwork.getAttribute('aria-selected'), 'true');

    // Shift-click, with no selection mode on: the row, then every row between.
    await button('Done').click();
    const mailRows = list.getByTestId('email-row');
    const ticked = () => mailRows.evaluateAll((rows) => rows.map((row) => row.getAttribute('aria-selected') === 'true'));
    await page.evaluate(async () => (await window.loadStore.mail()).useMailStore.getState().closeEmail());
    await mailRows.nth(3).getByTestId('row-subject').click({ modifiers: ['Shift'] });
    await bar.waitFor();
    assert.deepEqual((await ticked()).slice(0, 5), [false, false, false, true, false]);
    await mailRows.nth(1).getByTestId('row-subject').click({ modifiers: ['Shift'] });
    await mailRows.nth(1).and(page.locator('[aria-selected=true]')).waitFor();
    assert.deepEqual((await ticked()).slice(0, 5), [false, true, true, true, false]);
    assert.equal(await page.evaluate(async () => (await window.loadStore.mail()).useMailStore.getState().selectedEmailId), null);
    await bar.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await bar.waitFor({ state: 'hidden' });

    // The list grouped by sender does the same, by its rows and by its boxes.
    const groupBy = (emailListGrouping) => page.evaluate(async (value) =>
      (await window.loadSettingsStore()).useSettingsStore.setState({ emailListGrouping: value }), emailListGrouping);
    await groupBy('sender');
    const senders = page.getByTestId('sender-group-row');
    const boxes = page.locator('.desk-sender-selection input');
    await senders.nth(2).click({ modifiers: ['Shift'] });
    await bar.waitFor();
    assert.deepEqual(await boxes.evaluateAll((all) => all.slice(0, 4).map((box) => box.checked)), [false, false, true, false]);
    await boxes.nth(0).click({ modifiers: ['Shift'] });
    await page.locator('.desk-sender-selection input:checked').nth(2).waitFor();
    assert.deepEqual(await boxes.evaluateAll((all) => all.slice(0, 4).map((box) => box.checked)), [true, true, true, false]);
    assert.equal(await senders.nth(0).getAttribute('aria-expanded'), 'false');
    await bar.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await bar.waitFor({ state: 'hidden' });
    await groupBy('chronological');
    await artwork.getByTestId('row-subject').click();

    // The narrowest window still gets the compact toolbar. On macOS the window's buttons float over
    // its corner (x 16-76, y 21-35, window-frame.css), so nothing to press may sit under them.
    await page.setViewportSize({ width: 600, height: 700 });
    await page.locator('.compact-actions').waitFor();
    const corner = (mac) => page.evaluate(async (on) => {
      document.documentElement.classList.toggle('platform-mac', on);
      // The new padding is there a frame later.
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const row = document.querySelector('.compact-actions').getBoundingClientRect();
      const left = Math.min(...[...document.querySelectorAll('.compact-actions button')].map((b) => b.getBoundingClientRect().left));
      return { left, middle: (row.top + row.bottom) / 2, main: document.documentElement.classList.contains('main-window') };
    }, mac);
    const mac = await corner(true);
    assert.ok(mac.main);
    assert.ok(mac.left >= 80, `the first compact toolbar button starts at ${mac.left}, under the macOS window buttons`);
    assert.equal(mac.middle, 28, 'the compact toolbar is centred on the macOS window buttons');
    const plain = await corner(false);
    assert.ok(plain.left < 20, `an inset of ${plain.left} where nothing floats over the page`);

    // Every other screen that can fill the narrowest window: no text and no control under the buttons.
    await page.setViewportSize({ width: 600, height: 600 });
    const underButtons = (mac = true) => page.evaluate(async (on) => {
      document.documentElement.classList.toggle('platform-mac', on);
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const lights = { left: 16, right: 76, top: 21, bottom: 35 };
      const found = [];
      const look = (el, name, rects) => {
        for (const r of rects) {
          const [left, right] = [Math.max(r.left, lights.left), Math.min(r.right, lights.right)];
          const [top, bottom] = [Math.max(r.top, lights.top), Math.min(r.bottom, lights.bottom)];
          if (left >= right || top >= bottom) continue;
          // A screen in front covers what is under it.
          if (el.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) found.push(name);
        }
      };
      for (const el of document.querySelectorAll('button, input, select, a[href], [role="button"]'))
        look(el, el.getAttribute('aria-label') || el.innerText || el.tagName, [el.getBoundingClientRect()]);
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        if (!walk.currentNode.data.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(walk.currentNode);
        look(walk.currentNode.parentElement, walk.currentNode.data.trim(), range.getClientRects());
      }
      return [...new Set(found)];
    }, mac);
    // Each problem is collected, so one run names them all.
    const covered = [];
    const clear = async (name) => {
      // A dialog opens a little smaller than it ends.
      await page.waitForTimeout(400);
      const names = await underButtons();
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `corner-${name.replaceAll(' ', '-')}.png`) });
      if (names.length) covered.push(`${name}: ${names.join(', ')}`);
      console.log(`Window buttons, ${name}: ${names.length ? names.join(', ') : 'clear'}`);
    };
    const toolbar = page.locator('.compact-actions');
    await clear('open mail');
    await toolbar.locator('[data-nav-back]').click();
    await artwork.waitFor();
    await clear('mail list');
    await toolbar.locator('[aria-haspopup=dialog]').click();
    await page.locator('.compact-drawer .sidebar-header').waitFor();
    await clear('folder drawer');
    await page.keyboard.press('Escape');
    await page.locator('.compact-drawer').waitFor({ state: 'hidden' });
    await page.locator('.compact-compose').click();
    await page.getByTestId('compose-subject').waitFor();
    await clear('compose');
    // The check sees what it is for: without the class the title is where the buttons would be.
    assert.deepEqual(await underButtons(false), ['New Message']);
    await page.getByTestId('compose-content').getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByTestId('compose-subject').waitFor({ state: 'hidden' });
    if (!process.env.MV_DESKTOP_DIST) {
      const set = (store, state) => page.evaluate(async ([name, next]) => {
        const loaded = name === 'settings' ? await window.loadSettingsStore() : await window.loadStore[name]();
        loaded[`use${name[0].toUpperCase()}${name.slice(1)}Store`].setState(next);
      }, [store, state]);
      // Settings opens in the page only for WebDriver; on macOS it has a window of its own.
      await page.evaluate(() => { window.__WEBDRIVER__ = true; });
      await toolbar.getByRole('button', { name: /settings/i }).click();
      const settings = page.getByTestId('settings-page');
      await settings.waitFor();
      await clear('settings');
      // The nav cuts off what stands out of it: the search field's focus ring needs room there.
      await page.setViewportSize({ width: 1440, height: 960 });
      await settings.locator('.settings-sidebar .settings-search input').focus();
      const ringRoom = await settings.locator('.settings-sidebar .settings-search').evaluate((field) => {
        const { outlineWidth, outlineOffset } = getComputedStyle(field);
        const ring = parseFloat(outlineWidth) + parseFloat(outlineOffset);
        return field.getBoundingClientRect().top - ring - field.closest('.settings-navigation').getBoundingClientRect().top;
      });
      assert(ringRoom >= 0, `the settings search ring is cut off by ${-ringRoom}px`);
      await page.setViewportSize({ width: 600, height: 600 });
      await set('view', { views: [{ id: 'v1', name: 'Invoices', def: {} }] });
      await set('mail', { settingsRequest: { tab: 'views' } });
      await page.getByTestId('views-row-v1').click();
      await page.getByTestId('view-sender').waitFor();
      await clear('view editor');
      await settings.getByRole('button', { name: 'Close', exact: true }).first().click();
      await settings.waitFor({ state: 'hidden' });
      await page.evaluate(async () => { (await window.loadStore.focus()).useFocusStore.getState().start(25); });
      await page.getByTestId('focus-lock').waitFor();
      await clear('focus lock');
      await set('focus', { endsAt: null });
      await page.getByTestId('focus-lock').waitFor({ state: 'hidden' });
      // Last: it takes the accounts away, which is what gives the tour its Back.
      await set('mail', { accounts: [] });
      await page.getByTestId('welcome-screen').waitFor();
      await clear('no accounts');
      await set('settings', { onboardingComplete: false, onboardingSkippedAt: 'account' });
      await page.getByTestId('onboarding-back').waitFor();
      await clear('onboarding');
    }
    assert.deepEqual(covered, [], 'text or controls under the macOS window buttons');

    assert.deepEqual(errors, []);
    console.log(
      `Passed desktop entry, reader, search sheet, attachment filter (${matches}), and date selection (${count}).`,
    );
  } catch (e) {
    console.error(errors, (await page.locator('body').innerText()).slice(0, 500));
    throw e;
  }
} finally {
  await browser?.close();
  await server?.close();
  if (!process.env.MV_DESKTOP_DIST) await rm(outDir, { recursive: true, force: true });
}
