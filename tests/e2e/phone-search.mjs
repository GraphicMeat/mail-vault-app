// Exercise the production phone entry and its keyboard watcher over the isolated mail fixture.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { servePhone } from './phoneServer.js';

const devices = [
  { name: 'iPhone portrait', width: 393, height: 852, keyboard: 336, safe: { top: 59, bottom: 34 } },
  { name: 'iPhone landscape', width: 852, height: 393, keyboard: 177, safe: { left: 59, right: 59, bottom: 21 } },
  { name: 'iPhone landscape with keyboard toolbar', width: 852, height: 393, keyboard: 195,
    safe: { left: 59, right: 59, bottom: 21 }, colorScheme: 'dark' },
  { name: 'Duo folded', width: 466, height: 678, fold: 'closed', keyboard: 305, safe: { right: 84, bottom: 34 } },
  { name: 'Duo folded landscape', width: 678, height: 466, fold: 'closed', keyboard: 210, safe: { left: 84, bottom: 34 } },
  { name: 'Duo unfolded portrait', width: 669, height: 951, fold: 'open', keyboard: 336, safe: { top: 82, bottom: 34 } },
  { name: 'Duo unfolded', width: 951, height: 669, fold: 'open', keyboard: 301, safe: { right: 84, bottom: 34 } },
];

// On iOS only the visual viewport shrinks when the keyboard appears.
async function setKeyboard(page, height) {
  await page.evaluate((keyboard) => {
    const viewport = window.visualViewport;
    Object.defineProperty(viewport, 'height', { configurable: true, get: () => innerHeight - keyboard });
    viewport.dispatchEvent(new Event('resize'));
  }, height);
  await page.locator('html[data-phone-keyboard]').waitFor({ state: height ? 'attached' : 'detached' });
}

async function checkSearch(browser, url, { name, width, height, keyboard, safe, fold, colorScheme = 'light' }) {
  const page = await browser.newPage({
    viewport: { width, height }, screen: fold ? { width: 466, height: 678 } : { width, height },
    reducedMotion: 'reduce', deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', colorScheme,
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: safe });
    await page.addInitScript(() => { window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }; });
    await page.goto(url);
    await page.getByTestId('email-row').first().waitFor();
    assert.equal(await page.locator('html').getAttribute('data-fold'), fold ?? null, name);
    assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme, name);
    // Let the first run use the fixture's five rows and unavailable server.
    // A partial search must show the entire warning above the results.
    const toggle = page.getByTestId('mail-search-toggle');
    await toggle.tap();
    const input = page.getByTestId('mail-search-input');
    await input.fill('invoice');
    await setKeyboard(page, keyboard);
    const warning = page.getByTestId('search-error');
    await warning.waitFor();
    assert.match(await warning.innerText(), /Results may be incomplete\. Not searched: [^,]*,?[^,]*\+\d+ more/);
    assert.equal(await warning.getAttribute('role'), 'status');
    const result = page.getByTestId('email-row').first();
    const notice = await warning.boundingBox();
    const first = await result.boundingBox();
    assert.ok(notice.y + notice.height + 4 <= first.y,
      name + ': clipped warning ' + JSON.stringify({ notice, first }));
    assert.ok(first.y + first.height <= height - keyboard, name + ': warning displaced the first result');

    // Scrolling the results leaves the search bar in place; a finger on them puts the keyboard away.
    const panel = page.locator('#mail-search-panel');
    const bar = await panel.boundingBox();
    const scroller = await result.evaluateHandle(el => el.closest('.overflow-y-auto'));
    const scrolled = await scroller.evaluate(el => {
      const at = clientY => ({ bubbles: true, touches: [new Touch({ identifier: 1, target: el, clientY })] });
      el.dispatchEvent(new TouchEvent('touchstart', at(100)));
      el.dispatchEvent(new TouchEvent('touchmove', at(52)));
      el.scrollTop = 48;
      el.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
      return el.scrollTop;
    });
    if (height < width) assert.ok(scrolled > 0, name + ': the results did not scroll');
    await page.waitForTimeout(300);
    assert.deepEqual(await panel.boundingBox(), bar, name + ': the search bar moved with the results');
    assert.ok(await input.evaluate(el => document.activeElement !== el), name + ': the keyboard stayed over the results');
    await setKeyboard(page, 0);
    assert.ok((await scroller.evaluate(el => el.clientHeight)) >= 68, name + ': no room for a result under the search bar');
    assert.equal(await input.inputValue(), 'invoice', name);
    await input.tap();
    await setKeyboard(page, keyboard);

    // Retry with a healthy server and just the matching local invoice.
    await page.evaluate(() => {
      const invoke = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = async (command, args) => {
        if (args?.method === 'mobile.search.server') return { rows: [] };
        const result = await invoke(command, args);
        if (args?.method !== 'mobile.search.local') return result;
        const query = args.params.query.toLowerCase();
        return { ...result, rows: result.rows.filter(row => row.subject.toLowerCase().includes(query)) };
      };
    });
    await input.fill('Invoice');
    await warning.waitFor({ state: 'hidden' });
    const tools = ['search-filters-toggle', 'search-tags-button', 'search-history-button'];
    const save = page.getByTestId('save-search-as-view');
    await page.locator('[data-testid="save-search-as-view"]:enabled').waitFor();
    assert.ok(await input.evaluate(el => el === document.activeElement), name + ': typing lost focus');
    assert.equal(await input.inputValue(), 'Invoice', name);
    const field = await input.boundingBox();
    assert.ok(field && field.y >= 0 && field.y + field.height <= height - keyboard, name + ': hidden search field');
    const available = width - (safe.left || 0) - (safe.right || 0);
    if (available > 600) assert.ok(field.width > available / 2, name + ': search confined to list pane');
    let previous;
    for (const id of [...tools, 'save-search-as-view']) {
      const box = await page.getByTestId(id).boundingBox();
      const where = name + ': ' + id;
      assert.ok(box && box.y >= field.y + field.height, where + ' must be below the field');
      assert.ok(box.y + box.height <= height - keyboard, where + ' under keyboard');
      assert.ok(box.x >= (safe.left || 0) && box.x + box.width <= width - (safe.right || 0), where + ' outside safe area');
      if (previous) {
        assert.ok(box.x >= previous.x + previous.width && box.y < previous.y + previous.height, where + ' must share the tools row');
      }
      previous = box;
    }
    const mark = result.getByTestId('row-subject').locator('mark');
    assert.equal(await mark.innerText(), 'Invoice', name);
    const hit = await result.boundingBox();
    assert.ok(hit.y >= previous.y + previous.height && hit.y + hit.height <= height - keyboard,
      name + ': first result obscured ' + JSON.stringify(hit));

    // The first tap must survive the transition away from the focused query.
    await save.tap();
    const viewName = page.getByTestId('save-view-name');
    await viewName.waitFor();
    assert.ok(await viewName.evaluate(el => el === document.activeElement), name + ': save name not focused');
    await viewName.press('Escape');
    await viewName.waitFor({ state: 'hidden' });
    // A mouse press used to blur the input before mouseup, moving Help
    // into the reader pane and losing the click on a landscape phone.
    await input.focus();
    await page.getByTestId('search-operators-help').click();
    const help = page.getByTestId('search-operators-panel');
    await help.waitFor();
    await page.keyboard.press('Escape');
    await help.waitFor({ state: 'hidden' });
    await setKeyboard(page, 0);
    for (const id of tools) {
      await page.getByTestId(id).tap();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      if (id === 'search-filters-toggle') {
        if (name === 'Duo folded') {
          assert.ok(await dialog.locator('.desk-sheet-body').evaluate(el => el.scrollHeight <= el.clientHeight + 1), name + ': the filters do not fit');
        }
        await dialog.getByTestId('search-folder-scope').tap();
        await dialog.getByRole('option', { name: 'All folders' }).waitFor();
        await page.keyboard.type('zzz');
        assert.equal(await dialog.getByTestId('search-folder-scope').inputValue(), 'zzz', name + ': the first tap on Folder does not type');
        await dialog.getByTestId('search-folder-scope').fill('');
      }
      // On a foldable the X stands in the strip under the clock, and the page beside it is the sheet's.
      const railed = await page.evaluate(() => document.documentElement.hasAttribute('data-rail'));
      if (railed) {
        const [x, sheet, body] = await Promise.all([dialog.getByRole('button', { name: 'Close', exact: true }), dialog, dialog.locator('.desk-sheet-body')]
          .map(el => el.boundingBox()));
        assert.ok(x.x >= body.x + body.width && x.x + x.width <= width, name + ': ' + id + ' X outside the strip');
        assert.ok(x.y >= Math.max(230, sheet.y) - 1 && x.y + x.height <= sheet.y + sheet.height, name + ': ' + id + ' X under the clock or off its sheet');
      }
      await dialog.getByRole('button', { name: 'Close', exact: true }).tap();
      await dialog.waitFor({ state: 'hidden' });
    }
    // Closing gives the header its place back in one step: the rows never slide up under it first.
    await page.evaluate(() => {
      window.rowTops = [];
      const watch = () => {
        const row = document.querySelector('[data-testid=email-row]');
        if (row) window.rowTops.push(Math.round(row.getBoundingClientRect().top));
        window.rowWatch = requestAnimationFrame(watch);
      };
      watch();
    });
    await page.getByTestId('search-cancel').or(page.getByRole('button', { name: 'Cancel', exact: true })).tap();
    await input.waitFor({ state: 'hidden' });
    await toggle.waitFor();
    const tops = await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => {
      cancelAnimationFrame(window.rowWatch);
      done(window.rowTops);
    }))));
    assert.ok(Math.min(...tops) >= Math.min(tops[0], tops.at(-1)) - 1, name + ': rows jumped on close ' + tops);
    assert.deepEqual(errors, [], name);
    console.log('Passed search on ' + name);
  } finally {
    await page.close();
  }
}

const phone = await servePhone();
let browser;
try {
  browser = await chromium.launch();
  for (const device of devices) await checkSearch(browser, phone.url, device);
} finally {
  await browser?.close();
  await phone.close();
}
