// npm run test:e2e:phone — production phone entry, isolated fixture data and browser profiles.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { assertSidebarFooter } from './sidebarFooter.js';
import { assertReaderActions, pageExecutor, pageShots } from './readerActions.js';
import { servePhone } from './phoneServer.js';

async function bounds(locator) {
  await locator.waitFor();
  const box = await locator.boundingBox();
  assert.ok(box, 'Missing bounds for ' + locator);
  return { ...box, right: box.x + box.width, bottom: box.y + box.height };
}

async function checkRail(page, reading) {
  const { width, height } = page.viewportSize();
  const rail = page.locator('.duo-rail');
  const box = await bounds(rail);
  assert.ok(box.x >= width - 84 && box.right <= width, JSON.stringify(box));
  assert.ok(box.y > 0 && box.bottom < height);
  const buttons = rail.getByRole('button');
  assert.equal(await buttons.count(), reading ? 5 : 3);
  const targets = await Promise.all((await buttons.all()).map(bounds));
  for (const [index, target] of targets.entries()) {
    assert.ok(target.width >= 44 && target.width === target.height, JSON.stringify(target));
    assert.ok(target.x >= box.x && target.right <= box.right);
    assert.ok(target.y >= (index ? targets[index - 1].bottom : box.y) && target.bottom <= box.bottom);
  }
  // The clock, battery and a live activity reach 227pt down (a real Duo): nothing sits behind them.
  if (await page.locator('html[data-rail]').count()) assert.ok(targets[0].y >= 227, 'First button behind the clock: ' + targets[0].y);
  if (reading) {
    for (const name of ['expand', 'delete', 'move', 'reply']) {
      const action = rail.getByTestId('duo-' + name);
      assert.ok(await action.isVisible(), name + ' missing from reader rail');
      assert.ok(await action.isEnabled(), name + ' disabled for archived message');
    }
    const reader = await bounds(page.locator('[data-mail-reader]'));
    assert.ok(reader.right <= box.x, 'Reader overlaps actions ' + JSON.stringify({ reader, box }));
  }
  const compose = await bounds(rail.getByTestId('duo-compose'));
  assert.equal(compose.y, targets.at(-1).y);
  assert.ok(compose.bottom >= height - 50, 'Compose should be at the bottom right');
  return box;
}

// "…" with a finger: every action, Reply too, and no row framed until a key is used. The frame then
// has the round corners of the card.
async function checkMoreSheet(page) {
  const bar = page.locator('[data-mail-reader] .email-action-bar');
  await bar.locator('[data-quick-action]').first().waitFor();
  await page.waitForTimeout(100);
  // Reply stands in the bar on every phone, the foldable's rail having its own as well.
  assert.ok(await bar.locator('[data-quick-action=reply]').isVisible(), 'No Reply in the reader bar');
  const more = bar.locator('.quick-actions-trigger');
  // A wide bar holds them all and has no "…".
  if (!await more.count()) return assert.ok(page.viewportSize().width > 600, 'No More in the reader');
  await more.tap();
  const menu = page.locator('.desk-sheet [role=menu][data-surface=reader]');
  await menu.waitFor();
  await page.waitForTimeout(350);
  const look = () => menu.evaluate((el) => {
    const css = getComputedStyle(document.activeElement);
    return { rows: [...el.querySelectorAll('[data-quick-action]')].map((row) => row.dataset.quickAction),
      focused: document.activeElement.dataset.quickAction, outline: css.outlineStyle, corners: css.borderRadius };
  });
  const shots = pageShots(page, `phone-more-${page.viewportSize().width}`);
  await shots.shot('tapped');
  const tapped = await look();
  for (const id of ['reply', 'forward', 'archive', 'star', 'source']) assert.ok(tapped.rows.includes(id), id + ' missing: ' + tapped.rows);
  assert.equal(new Set(tapped.rows).size, tapped.rows.length);
  assert.equal(tapped.focused, tapped.rows[0]);
  assert.equal(tapped.outline, 'none', JSON.stringify(tapped));
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await shots.shot('keyed');
  const keyed = await look();
  assert.deepEqual([keyed.focused, keyed.outline, keyed.corners], [tapped.rows[0], 'solid', '16px 16px 0px 0px']);
  await page.locator('.desk-sheet header').getByRole('button', { name: 'Close' }).tap();
  await page.locator('.desk-sheet').waitFor({ state: 'hidden' });
}

async function checkReaderActions(page, request) {
  // The shared phone fixture has folders and messages but no reply-preparation
  // endpoint. Extend only this page's engine, recording the actual mail identity.
  await page.evaluate(() => {
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = async (command, args) => {
      if (command === 'daemon_rpc' && args.method === 'mobile.compose.prepare') {
        window.replyRequest = args.params;
        return { to: 'ann@example.com', subject: 'Re: Archived invoice', quoteText: 'Invoice attached.' };
      }
      return invoke(command, args);
    };
  });
  await page.getByTestId('duo-move').tap();
  const folders = page.getByRole('dialog');
  await folders.getByRole('button', { name: 'Projects', exact: true }).tap();
  assert.equal(await folders.getByRole('button', { name: 'Archive', exact: true }).count(), 0);
  assert.ok(await folders.getByRole('button', { name: /Move.*1/ }).isEnabled());
  await folders.getByRole('button', { name: 'Cancel' }).tap();
  await page.getByTestId('duo-delete').tap();
  const review = page.getByRole('alertdialog');
  await review.locator('.reader-sheet-message').waitFor();
  assert.match(await review.locator('.reader-sheet-message').innerText(), /Archive/);
  await review.getByRole('button', { name: 'Cancel' }).tap();
  await page.getByTestId('duo-reply').tap();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="compose-subject"]')?.value === 'Re: Archived invoice',
  );
  assert.deepEqual(await page.evaluate(() => window.replyRequest), {
    mode: 'reply',
    accountId: request.accountId,
    folder: request.folder,
    uid: request.uid,
  });
  await page.getByTestId('compose-close').tap();
  await page.getByTestId('compose-modal').waitFor({ state: 'hidden' });
}

// iOS keeps the page's own size under the keyboard and shrinks the visual viewport alone.
const setKeyboard = (page, height) => page.evaluate((keyboard) => {
  const viewport = window.visualViewport;
  Object.defineProperty(viewport, 'height', { configurable: true, get: () => window.innerHeight - keyboard });
  viewport.dispatchEvent(new Event('resize'));
}, height);

async function checkAboveKeyboard(page, name, targets) {
  const { height } = page.viewportSize();
  const keyboard = 260;
  await setKeyboard(page, keyboard);
  await pageShots(page, 'phone-keyboard').shot(name);
  for (const target of targets) {
    // The sheet moves up with the keyboard: judged where it comes to rest.
    const clear = (box) => box.y >= 0 && box.bottom <= height - keyboard;
    let box = await bounds(target);
    for (let i = 0; i < 20 && !clear(box); i++) {
      await page.waitForTimeout(50);
      box = await bounds(target);
    }
    assert.ok(clear(box), name + ' under the keyboard ' + JSON.stringify(box));
  }
  await setKeyboard(page, 0);
}

async function checkSendLaterKeyboard(page) {
  await page.getByTestId('compose-schedule-toggle').tap();
  const hours = page.getByTestId('compose-later-hours');
  await hours.waitFor();
  assert.equal(await hours.getAttribute('inputmode'), 'numeric');
  await checkAboveKeyboard(page, 'send-later', [
    page.locator('.filter-dialog header'), hours, page.getByTestId('compose-later-minutes'),
  ]);
  await page.locator('.filter-dialog header').getByRole('button').tap();
  await page.locator('.filter-dialog').waitFor({ state: 'hidden' });
}

async function checkNewFolderKeyboard(page) {
  await page.evaluate(async () => (await window.loadFolderOpsStore()).useFolderOpsStore.getState().openNewFolder(null));
  const field = page.getByTestId('folder-name-input');
  await field.waitFor();
  await field.fill('Receipts');
  const dialog = page.locator('.mail-dialog').filter({ has: field });
  await checkAboveKeyboard(page, 'new-folder', [field, dialog.getByRole('button', { name: 'Create' })]);
  await dialog.getByRole('button', { name: 'Cancel' }).tap();
  await field.waitFor({ state: 'hidden' });
}

// Fewer folders match with each letter and the sidebar gets shorter: its field, and what it finds, stay
// over the keyboard.
async function checkFindFolderKeyboard(page, drawer) {
  // Every shortcut shown, so the sidebar scrolls.
  const hidden = await page.evaluate(async () => {
    const { useSettingsStore: store } = await window.loadSettingsStore();
    const before = store.getState().sidebarHidden;
    store.setState({ sidebarHidden: {} });
    return before;
  });
  await drawer.locator('.sidebar-find-folded').tap();
  const field = drawer.locator('.sidebar-find-field input');
  await field.tap();
  await setKeyboard(page, 336);
  const visible = page.viewportSize().height - 336;
  for (const text of ['', 'a', 'arc', 'nothing like it']) {
    await field.fill(text);
    await page.waitForTimeout(100);
    await pageShots(page, `phone-find-folder-${page.viewportSize().width}`).shot(text.split(' ')[0] || 'empty');
    const box = await bounds(field);
    assert.ok(box.y >= 0 && box.bottom <= visible, `Find folder under the keyboard with "${text}" ` + JSON.stringify(box));
    assert.ok(await field.evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return document.elementFromPoint(x + width / 2, y + height / 2) === el;
    }), `Find folder covered with "${text}"`);
    // A phone on its side has room for the field alone.
    if (text === 'nothing like it' || visible < 200) continue;
    const found = await bounds(drawer.locator('.sidebar-folder-list .review-folder').first());
    assert.ok(found.y >= box.bottom && found.bottom <= visible, `Folders found with "${text}" under the keyboard ` + JSON.stringify(found));
  }
  await field.fill('');
  await field.blur();
  await setKeyboard(page, 0);
  await drawer.locator('.sidebar-find-row .sidebar-fold-toggle').tap();
  await page.evaluate(async (before) =>
    (await window.loadSettingsStore()).useSettingsStore.setState({ sidebarHidden: before }), hidden);
}

async function checkFocus(page, drawer) {
  const button = drawer.getByTestId('focus-button');
  await button.tap();
  const dialog = drawer.getByTestId('focus-dialog');
  await dialog.getByTestId('focus-custom').fill('7');
  assert.ok(await dialog.evaluate((el) => el.contains(document.activeElement)));
  await dialog.getByRole('button', { name: 'Close' }).tap();
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await button.isVisible(), 'Canceling a Focus session should keep the drawer open');
  await button.tap();
  await dialog.getByTestId('focus-custom').fill('7');
  await dialog.getByTestId('focus-scene-none').tap();
  await dialog.getByTestId('focus-start').tap();
  await drawer.waitFor({ state: 'hidden' });
  const lock = page.getByTestId('focus-lock');
  await lock.waitFor();
  // The custom 7 minutes, counting down. A full minute allows for a slow CI runner.
  assert.match(await lock.getByTestId('focus-remaining').innerText(), /^0?(?:7:00|6:[0-5]\d)$/);
  await lock.getByTestId('focus-unlock-early').tap();
  await lock.getByTestId('focus-unlock-confirm').tap();
  await lock.waitFor({ state: 'hidden' });
  await page.getByTestId('focus-early').getByRole('button', { name: 'Close' }).tap();
  await page.getByTestId('focus-early').waitFor({ state: 'hidden' });
}

/** A finger from `x` to the middle of the screen, as the browser itself reports touches. */
// `mail`: the open mail follows the finger itself, elsewhere a chevron does.
async function swipeBack(page, x, y, { midway, mail = false, reach = 0.6 } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, at) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at == null ? [] : [{ x: at, y }] });
  await send('touchStart', x);
  let last = x;
  // The page's own width: a fold (checkFolding) changes it behind Playwright's back.
  const width = await page.evaluate(() => window.innerWidth);
  for (let at = x + 8; at < x + width * reach; at += 24) await send('touchMove', last = at);
  if (mail) {
    await page.locator('[data-swiping]').waitFor();
    const left = (await bounds(page.locator('[data-mail-reader]'))).x;
    assert.ok(Math.abs(left - (last - x - 10)) <= 2, `The mail is at ${left}, the finger moved ${last - x}`);
    // The list under it is drawn, not only shown.
    await page.locator('[data-mail-list] [data-testid="email-row"]').first().waitFor();
  } else await page.locator('.swipe-back-hint[data-ready]').waitFor();
  await midway?.();
  // Lifted within 100ms of its last move a finger is a flick, which goes back from anywhere.
  if (reach < 1 / 3) await page.waitForTimeout(150);
  await send('touchEnd');
  await cdp.detach();
}

// On a foldable nothing a layer holds runs under the status cluster at the right edge. A sheet's X
// stands in that strip, lower than the cluster reaches (duo.js --mv-rail-top).
async function checkClear(page, name, layer) {
  await layer.waitFor();
  await page.waitForTimeout(350);
  await pageShots(page, `phone-clear-${page.viewportSize().width}`).shot(name);
  const under = await layer.evaluate((el) => [...el.querySelectorAll('button, a, input, h1, h2, h3, [role^=menuitem], [role=switch]')]
    .filter((node) => node.getClientRects().length && node.getBoundingClientRect().right > window.innerWidth - 84 + 1)
    .filter((node) => !(node.matches('.desk-sheet-page > header > button:last-child') && node.getBoundingClientRect().top >= 229))
    .map((node) => `${node.getAttribute('aria-label') || node.textContent}: ${node.getBoundingClientRect().right}`));
  assert.deepEqual(under, [], name + ' runs under the clock');
}

async function checkLayersClear(page, menu, drawer) {
  await page.locator('[data-mail-list]').getByRole('button', { name: 'Filters and view' }).tap();
  await checkClear(page, 'filters', page.locator('.desk-sheet'));
  const timeline = page.locator('.desk-sheet').getByRole('switch', { name: 'Timeline' });
  const before = await timeline.getAttribute('aria-checked');
  await timeline.tap();
  assert.notEqual(await timeline.getAttribute('aria-checked'), before, 'Timeline is a switch in the sheet');
  await page.locator('.desk-sheet header').getByRole('button', { name: 'Close' }).tap();
  await page.locator('.desk-sheet').waitFor({ state: 'hidden' });
  await menu.tap();
  await drawer.locator('.sidebar-header-tools').getByRole('button', { name: 'More' }).tap();
  await checkClear(page, 'more', page.locator('.desk-sheet'));
  await page.locator('.desk-sheet header').getByRole('button', { name: 'Close' }).tap();
  await page.locator('.desk-sheet').waitFor({ state: 'hidden' });
  await page.evaluate(async () => (await window.loadFolderOpsStore()).useFolderOpsStore.getState().openNewFolder(null));
  const dialog = page.locator('.mail-dialog').filter({ has: page.getByTestId('folder-name-input') });
  await checkClear(page, 'dialog', dialog);
  await dialog.getByRole('button', { name: 'Cancel' }).tap();
  await dialog.waitFor({ state: 'hidden' });
  await drawer.locator('.sidebar-collapse-toggle').tap();
  await drawer.waitFor({ state: 'hidden' });
  await page.getByTestId('duo-compose').tap();
  await page.getByTestId('compose-schedule-toggle').tap();
  await checkClear(page, 'send-later', page.locator('.filter-sheet'));
  await page.locator('.filter-dialog header').getByRole('button').tap();
  await page.locator('.filter-dialog').waitFor({ state: 'hidden' });
  await page.getByTestId('compose-close').tap();
  await page.getByTestId('compose-modal').waitFor({ state: 'hidden' });
}

async function checkSwipeBack(page, list, reader, subject) {
  // Over the mail itself: its frame takes the touch, the page never sees it.
  const frame = await bounds(reader.locator('iframe'));
  assert.ok(frame.x < 19, 'The mail frame no longer reaches the edge zone: ' + frame.x);
  assert.equal(await list.isVisible(), false);
  const y = Math.min(frame.y + 40, page.viewportSize().height - 20);
  assert.equal(await page.evaluate((at) => document.elementFromPoint(19, at)?.tagName, y), 'IFRAME');
  // Short of a third it comes home, and the mail stays open.
  await swipeBack(page, 120, y, { mail: true, reach: 0.2 });
  await page.locator('[data-swiping]').waitFor({ state: 'detached' });
  // Reduced motion still gives a transition one frame (app-main.css).
  await page.waitForTimeout(50);
  assert.equal((await bounds(reader)).x, 0);
  assert.equal(await list.isVisible(), false);
  // From the middle of the mail as from its edge.
  await swipeBack(page, 120, y, { mail: true, midway: () => pageShots(page, 'phone-swipe-back').shot('mail') });
  await list.waitFor();
  await reader.waitFor({ state: 'hidden' });
  await page.locator('[data-swiping]').waitFor({ state: 'detached' });
  await subject.tap();
  await reader.waitFor();
  assert.equal((await bounds(reader)).x, 0, 'The next mail opens in place');
  await swipeBack(page, 19, y, { mail: true });
  await list.waitFor();
  await reader.waitFor({ state: 'hidden' });
  // Over the page around it.
  await subject.tap();
  await reader.waitFor();
  await swipeBack(page, 3, 300, { mail: true });
  await list.waitFor();
  // Settings: one level at a time, then out.
  await page.locator('.compact-actions').getByRole('button', { name: 'Settings' }).tap();
  const settings = page.getByTestId('settings-page');
  await settings.locator('.settings-navigation button', { hasText: 'Appearance' }).first().tap();
  await settings.getByRole('button', { name: 'Back' }).waitFor();
  await swipeBack(page, 3, 300);
  await settings.locator('[data-home]').waitFor();
  await swipeBack(page, 3, 300);
  await settings.waitFor({ state: 'hidden' });
  assert.ok(await list.isVisible());
}

// The wheel a held row opens lights what is under the finger, from the hold to a later tap.
async function checkWheel(page, subject) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, x, y) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x == null ? [] : [{ x, y }] });
  const wheel = page.locator('.quick-actions-radial');
  const hot = wheel.locator('[data-hot]');
  const row = await bounds(subject);
  await send('touchStart', row.x + 20, row.y + 5);
  await wheel.waitFor();
  await page.waitForTimeout(300);
  const box = await bounds(wheel);
  const [cx, cy] = [box.x + box.width / 2, box.y + box.height / 2];
  // Once around the ring: always one wedge lit, and it is the one under the finger.
  const around = async () => {
    for (let deg = 0; deg < 360; deg += 9) {
      const [x, y] = [cx + Math.cos(deg * Math.PI / 180) * box.width * 0.36, cy + Math.sin(deg * Math.PI / 180) * box.width * 0.36];
      await send('touchMove', x, y);
      assert.equal(await hot.count(), 1, 'Lit wedges at ' + deg);
      assert.ok(await page.evaluate(([px, py]) => {
        const under = document.elementFromPoint(px, py)?.closest('.quick-action-radial-item');
        return !under || under.hasAttribute('data-hot');
      }, [x, y]), 'Another wedge is lit at ' + deg);
    }
  };
  await around();
  await pageShots(page, 'phone-wheel').shot('lit');
  // The list under the wheel stays: no row swiped along, no pull to refresh.
  const under = await bounds(subject);
  assert.deepEqual([under.x, under.y], [row.x, row.y]);
  await send('touchMove', cx, cy);
  assert.equal(await hot.count(), 0);
  await send('touchEnd');
  await wheel.waitFor({ state: 'hidden' });
  // Held and let go in place it stays open; the next finger is followed too.
  await send('touchStart', row.x + 20, row.y + 5);
  await wheel.waitFor();
  await page.waitForTimeout(300);
  await send('touchEnd');
  await page.waitForTimeout(400);
  assert.ok(await wheel.isVisible());
  await send('touchStart', cx, cy - box.width * 0.36);
  assert.equal(await hot.count(), 1);
  await around();
  await send('touchMove', cx, cy);
  assert.equal(await hot.count(), 0);
  await send('touchEnd');
  await wheel.waitFor({ state: 'hidden' });
  await cdp.detach();
}

// The same button looks the same wherever it is: the glyph, its colour and the shape behind it.
const look = (locator) => locator.evaluate((el) => {
  const { color, backgroundColor, boxShadow, borderRadius } = getComputedStyle(el);
  const icon = el.querySelector('svg');
  return { color, backgroundColor, boxShadow, round: parseFloat(borderRadius) >= 24 || borderRadius === '50%',
    icon: icon.getBoundingClientRect().width, iconColor: getComputedStyle(icon).color };
});
async function checkButtons(page, menu, drawer, duo) {
  const home = await look(duo ? page.getByTestId('duo-compose') : page.locator('.compact-actions').getByRole('button', { name: 'Settings' }));
  const glyph = (locator) => locator.locator('svg').evaluate((el) => el.innerHTML);
  const folders = await glyph(menu);
  await menu.tap();
  const hide = drawer.locator('.sidebar-collapse-toggle');
  assert.equal(await glyph(hide), folders);
  await page.waitForTimeout(200);
  assert.deepEqual(await look(hide), home);
  assert.deepEqual(await look(drawer.getByTestId('open-settings')), home);
  await pageShots(page, `phone-buttons-${duo}`).shot('sidebar');
  await drawer.getByTestId('open-settings').tap();
  const settings = page.getByTestId('settings-page');
  assert.deepEqual(await look(settings.getByRole('button', { name: 'Close', exact: true })), home);
  await settings.locator('.settings-navigation button', { hasText: 'Appearance' }).first().tap();
  const back = settings.getByRole('button', { name: 'Back', exact: true });
  await back.waitFor();
  assert.deepEqual(await look(back), home);
  await pageShots(page, `phone-buttons-${duo}`).shot('settings');
  await settings.getByRole('button', { name: 'Close', exact: true }).tap();
  await settings.waitFor({ state: 'hidden' });
}

// Closing Report a bug lands back in the drawer, scrolled where it was.
async function checkReportBug(drawer) {
  const button = drawer.getByRole('button', { name: 'Report a bug', exact: true });
  const dialog = drawer.getByTestId('bug-report-dialog');
  const scroll = () => drawer.evaluate((el) => [...el.querySelectorAll('*')].map((n) => n.scrollTop));
  await drawer.evaluate((el) => {
    for (const n of el.querySelectorAll('*')) if (n.scrollHeight > n.clientHeight) n.scrollTop = 40;
  });
  // On a low screen the footer scrolls with the rest.
  await button.scrollIntoViewIfNeeded();
  const before = await scroll();
  await button.tap();
  await dialog.getByRole('button', { name: 'Close' }).tap();
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await button.isVisible(), 'Closing Report a bug should keep the drawer open');
  assert.deepEqual(await scroll(), before);
}

// The letters are the tapped field's, from the first one. To takes the focus as the letter opens, the
// editor and its parts mount after it, and each may take it once more: Subject is tapped the moment
// it is drawn, `wait` ms after, and typed into for longer than any of them needs.
const SUBJECT = 'Quarterly numbers for Tuesday, room four';
async function typeSubject(page, what) {
  const subject = page.getByTestId('compose-subject');
  const box = await bounds(subject);
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  // Real keys, to whatever has the focus: `fill` would name the field.
  await page.keyboard.type(SUBJECT, { delay: 30 });
  const to = page.getByTestId('compose-to');
  assert.deepEqual({ subject: await subject.inputValue(), to: await to.inputValue(), recipients: await to.getAttribute('data-value') },
    { subject: SUBJECT, to: '', recipients: '' }, what);
}
async function checkSubjectTyping(page, compose) {
  for (const wait of [0, 60, 250, 700]) {
    await compose.tap();
    await page.getByTestId('compose-subject').waitFor();
    await page.waitForTimeout(wait);
    await typeSubject(page, `Subject tapped ${wait} ms after the letter opened`);
    await page.getByTestId('compose-subject').fill('');
    await page.getByTestId('compose-close').tap();
    await page.getByTestId('compose-modal').waitFor({ state: 'hidden' });
  }
}

// The plan ends while the app is open: only the subscribe screen is left, and the app starts over once it is back.
async function checkPlanEnds(page) {
  const say = (premium) => page.evaluate((p) => window.__MV_MOCK.emit('mobile.premium.changed', p), premium);
  await say({ premium: false, source: null, expiresMs: null });
  await page.getByTestId('subscribe-screen').waitFor();
  assert.equal(await page.getByTestId('sidebar').count(), 0, 'the app is gone');
  assert.equal(await page.getByTestId('subscription-gate').evaluate((el) => el.scrollWidth - el.clientWidth), 0, 'the screen fits');
  await Promise.all([page.waitForEvent('load'), say({ premium: true, source: 'apple', expiresMs: Date.now() + 864e5 })]);
  await page.locator('[data-mail-list]').waitFor();
}

async function checkPhone(browser, url, width, height, layout) {
  const page = await browser.newPage({
    // Measure resting touch targets instead of the 140ms press scale.
    reducedMotion: 'reduce',
    viewport: { width, height },
    screen: { width, height },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'en-US',
  });
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const duo = layout !== 'regular';
  const open = layout === 'open';
  const menu = page.locator(duo ? '.duo-folders' : '.compact-actions [aria-haspopup="dialog"]');
  const drawer = page.locator('.compact-drawer');
  const compose = page.locator(duo ? '[data-testid="duo-compose"]' : '.compact-compose');
  const list = page.locator('[data-mail-list]');
  const reader = page.locator('[data-mail-reader]');
  const expand = page.getByTestId('duo-expand');
  const subject = page.getByTestId('row-subject');
  try {
    await page.goto(url);
    await page.getByTestId('email-row').first().waitFor();
    assert.equal(await page.locator('html').getAttribute('data-fold'), duo ? layout : null);
    assert.equal(await page.locator('[data-split-mail]').count(), open ? 1 : 0);
    const senderSize = await page
      .locator('.ios-sender')
      .first()
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    assert.ok(senderSize >= 18, 'Sender font too small: ' + senderSize);
    assert.equal(
      await page.locator('.mail-list-custody-status:visible, .mail-state-legend:visible').count(),
      0,
    );

    const listBox = await bounds(list);
    const menuBox = await bounds(menu);
    if (duo) {
      const rail = await checkRail(page, false);
      assert.ok(menuBox.x >= 12 && menuBox.y >= 12 && menuBox.width >= 44 && menuBox.height >= 44);
      assert.ok(menuBox.right <= (await bounds(page.locator('.mail-list-header h2'))).x);
      assert.ok(listBox.right <= rail.x, 'List overlaps actions');
      if (open) {
        const pane = await bounds(reader);
        assert.ok(listBox.width >= Math.min(width * 0.35, 350) && listBox.right <= pane.x);
        assert.ok(
          pane.right <= rail.x && pane.width > (width > 800 ? 400 : 280),
          JSON.stringify({ pane, rail }),
        );
      }
    } else {
      assert.equal(await page.locator('.duo-rail').count(), 0);
      assert.ok(menuBox.x < 20 && (await bounds(compose)).x < width - 42);
    }

    // First of all, while the editor's code still loads.
    await checkSubjectTyping(page, compose);
    await compose.tap();
    await page.getByTestId('compose-subject').waitFor();
    assert.equal(await page.getByTestId('compose-subject').inputValue(), '');
    if (duo) assert.equal(await page.locator('.duo-toolbar').isVisible(), false);
    else await checkSendLaterKeyboard(page);
    await page.getByTestId('compose-close').tap();
    await page.getByTestId('compose-modal').waitFor({ state: 'hidden' });

    await checkButtons(page, menu, drawer, duo && layout);
    // A narrower phone gets a menu instead (QuickActionsWheel.jsx radialFits).
    if (duo && await page.locator('html[data-rail]').count()) await checkLayersClear(page, menu, drawer);
    if (layout === 'closed') await checkWheel(page, subject.first());

    await menu.tap();
    const badge = drawer.getByTestId('view-count-v1');
    await badge.waitFor();
    if (!duo) await checkNewFolderKeyboard(page);
    await checkFindFolderKeyboard(page, drawer);
    // The desktop footer assertion accepts a WebDriver-style script executor.
    await assertSidebarFooter({ execute: (script) => page.evaluate(script) }, 44);
    assert.equal(await drawer.locator('.sidebar-version').count(), 0);
    assert.equal(await badge.innerText(), '1');
    await checkReportBug(drawer);
    assert.equal(await drawer.locator('[aria-label="Personal"] .sidebar-group-open').count(), 1);
    assert.equal(await drawer.locator('[aria-label="Personal"] .sidebar-account-open').count(), 0);
    await drawer.getByTestId('view-row-v1').tap();
    await drawer.waitFor({ state: 'hidden' });
    await subject.filter({ hasText: /^Archived invoice$/ }).waitFor();
    assert.deepEqual(await subject.allTextContents(), ['Archived invoice']);
    // Turning read midway changes "Mark read" to a longer word, and with it how many actions fit.
    await page.evaluate(async () => (await window.loadSettingsStore()).useSettingsStore.setState({ markAsReadMode: 'manual' }));
    await subject.tap();
    await page.waitForFunction(() => !!window.lastBodyRequest);
    const request = await page.evaluate(() => window.lastBodyRequest);
    assert.equal(request.accountId, 'a3');
    assert.equal(request.folder, 'Archive');
    await reader.waitFor();
    // A link in the mail leaves for the browser.
    await reader.frameLocator('iframe').getByRole('link', { name: 'Open the page' }).tap();
    await page.waitForFunction(() => window.openedUrls?.length, null, { timeout: 5000 });
    assert.deepEqual(await page.evaluate(() => window.openedUrls), ['https://example.com/page']);
    await checkMoreSheet(page);
    await page.evaluate(async () => {
      window.__SETTINGS_STORE__ = (await window.loadSettingsStore()).useSettingsStore;
    });
    console.log('Reader actions', layout, width,
      await assertReaderActions(pageExecutor(page), pageShots(page, `phone-${layout}-${width}`)));
    if (duo) {
      await checkRail(page, true);
      await checkReaderActions(page, request);
      if (open) {
        const split = await bounds(reader);
        assert.equal(await expand.getAttribute('aria-label'), 'Expand email');
        await expand.tap();
        await list.waitFor({ state: 'hidden' });
        assert.equal(await menu.isVisible(), false);
        const full = await bounds(reader);
        assert.ok(full.width >= split.width + listBox.width - 2, JSON.stringify({ full, split, listBox }));
        assert.equal(await expand.getAttribute('aria-label'), 'Show message list');
        await checkRail(page, true);
        await expand.tap();
        await list.waitFor();
        assert.equal((await bounds(reader)).width, split.width);
      } else {
        assert.equal(await list.isVisible(), false);
        assert.equal(await expand.getAttribute('aria-label'), 'Back');
        await expand.tap();
        await reader.waitFor({ state: 'hidden' });
      }
      assert.equal(await subject.innerText(), 'Archived invoice');
    }
    if (!duo) await checkSwipeBack(page, list, reader, subject);
    await menu.tap();
    await drawer.locator('[aria-label="Work"] .sidebar-group-open').tap();
    await drawer.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => {
      const subjects = [...document.querySelectorAll('[data-testid="row-subject"]')];
      return subjects.length > 0 && subjects.every((s) => s.textContent.startsWith('a1 '));
    });
    await menu.tap();
    await checkFocus(page, drawer);
    await subject.first().waitFor();
    if (duo) {
      // Removing one fictional message should advance within the visible inbox.
      await page.evaluate(() => {
        const invoke = window.__TAURI__.core.invoke;
        window.__TAURI__.core.invoke = async (command, args) => {
          if (command !== 'daemon_rpc') return invoke(command, args);
          const { method, params } = args;
          if (method === 'mobile.actions.apply' && params.kind === 'delete') {
            window.deleted = params;
            return { queued: params.uids.length, skipped: [] };
          }
          const result = await invoke(command, args);
          if (
            method === 'mobile.messages.page' &&
            window.deleted &&
            window.deleted.accountId === params.accountId &&
            window.deleted.folder === params.folder
          ) {
            result.rows = result.rows.filter((row) => !window.deleted.uids.includes(row.uid));
            result.total = result.rows.length;
          }
          return result;
        };
      });
      await subject.first().tap();
      await page.waitForFunction(() => window.lastBodyRequest?.folder === 'INBOX');
      const opened = await page.evaluate(() => window.lastBodyRequest);
      await page.getByTestId('duo-delete').tap();
      const confirmation = page.getByRole('alertdialog');
      await confirmation.locator('.reader-confirm').tap();
      await page.waitForFunction(
        () => window.deleted && window.lastBodyRequest.uid === window.deleted.uids[0] - 1,
      );
      const deleted = await page.evaluate(() => window.deleted);
      assert.equal(deleted.accountId, opened.accountId);
      assert.equal(deleted.folder, opened.folder);
      assert.deepEqual(deleted.uids, [opened.uid]);
      await reader.waitFor();
    }
    await checkPlanEnds(page);
    assert.deepEqual(errors, []);
    console.log('Passed phone sidebar', layout, width, height);
  } catch (error) {
    console.error('Phone sidebar', layout, width, height, errors);
    throw error;
  } finally {
    await page.close();
  }
}

// Folding and unfolding a running app as the device does: `window.screen` stays the outer display,
// open on its side reports a rotation, and the insets come from the system (env(), not --safe-*).
// Sizes, angles and insets as the simulator reports them (iOS 27.3). `rail`: what the clock takes of
// the right edge; open and upright the clock runs across the top instead. `hole`: the camera of the
// folded screen on its side, 37pt across, 48pt from both edges of its corner.
const FOLDABLE = {
  closed: { width: 466, height: 678, angle: 0, safe: { right: 84, bottom: 34 }, rail: 84 },
  open: { width: 951, height: 669, angle: 270, safe: { right: 84, bottom: 34 }, rail: 84 },
  openUpright: { width: 669, height: 951, angle: 0, safe: { top: 82, bottom: 34 }, rail: 0 },
  closedSide: { width: 678, height: 466, angle: 90, safe: { left: 84, bottom: 34 }, rail: 0, hole: [48, 48] },
  closedOther: { width: 678, height: 466, angle: 270, safe: { right: 84, bottom: 34 }, rail: 0, hole: [678 - 48, 466 - 48] },
};
// Buttons, fields, titles and subjects drawn under the camera.
const underHole = (page, hole) => page.evaluate(([cx, cy]) =>
  [...document.querySelectorAll('button, input, h1, h2, h3, [role^=menuitem], [data-testid=row-subject], .ios-sender')].filter((el) => {
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const box = el.getBoundingClientRect();
    if (box.width < 3 || box.right <= cx - 18.5 || box.left >= cx + 18.5 || box.bottom <= cy - 18.5 || box.top >= cy + 18.5) return false;
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return top && (el.contains(top) || top.contains(el));
  }).map((el) => `${el.getAttribute('aria-label') || el.dataset.testid || el.textContent.slice(0, 40)} in ${el.parentElement.className}`), hole);
async function checkFolding(browser, url) {
  const context = await browser.newContext({
    reducedMotion: 'reduce', viewport: { width: 466, height: 678 }, screen: { width: 466, height: 678 },
    deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    // Headless Chromium keeps the angle at 0, and turning the folded screen over changes no size.
    window.turned = 0;
    window.realSize = Object.fromEntries(['innerWidth', 'innerHeight'].map((name) => [name, Object.getOwnPropertyDescriptor(window, name)]));
    Object.defineProperty(ScreenOrientation.prototype, 'angle', { configurable: true, get: () => window.turned });
  });
  const cdp = await context.newCDPSession(page);
  const fold = async (posture, stale) => {
    const { width, height, angle, safe } = FOLDABLE[posture];
    if (page.url() !== 'about:blank') await page.evaluate((keep) => {
      for (const name of ['innerWidth', 'innerHeight']) {
        const now = keep && window[name];
        if (keep) Object.defineProperty(window, name, { configurable: true, get: () => now });
        else if (window.realSize) Object.defineProperty(window, name, window.realSize[name]);
      }
    }, stale);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 0, right: 0, ...safe } });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 2, mobile: true, screenWidth: 466, screenHeight: 678,
      screenOrientation: { type: angle === 90 ? 'landscapePrimary' : angle ? 'landscapeSecondary' : 'portraitPrimary', angle },
    });
    if (page.url() !== 'about:blank') {
      await page.waitForFunction((w) => document.documentElement.clientWidth === w, width);
      await page.evaluate((to) => { window.turned = to; window.dispatchEvent(new Event('orientationchange')); }, angle);
    }
    await page.waitForTimeout(300);
  };
  const clock = 227;
  const failures = [];
  const check = (ok, message) => { if (!ok) failures.push(message); };
  // On its side, folded, both ways round: nothing to press or to read lies under the camera.
  const checkHole = async (what) => {
    for (const posture of ['closedSide', 'closedOther']) {
      await fold(posture);
      const under = await underHole(page, FOLDABLE[posture].hole);
      check(!under.length, `${posture}: ${what}: the camera lies on ${under}`);
    }
  };
  try {
    await fold('closed');
    await page.goto(url);
    await page.getByTestId('email-row').first().waitFor();

    for (const posture of ['closed', 'open', 'openUpright']) {
      await fold(posture);
      const strip = await bounds(page.locator('.duo-rail'));
      const list = await bounds(page.locator('[data-mail-list]'));
      const { width, rail } = FOLDABLE[posture];
      check(strip.width === (rail || 72), `${posture}: the strip is ${strip.width}pt, not ${rail || 72}pt`);
      check(list.right <= width - rail, `${posture}: the list ends at ${list.right}, under the clock`);
    }
    // Open, the list and the reader stand side by side, whatever pane place a desktop's settings
    // brought along, and also while the window still gives the folded screen's size (WebKit's first
    // resize of an unfold does, and the next one is not certain).
    for (const layoutMode of ['three-column', 'two-column']) {
      await page.evaluate(async (mode) => (await window.loadSettingsStore()).useSettingsStore.setState({ layoutMode: mode }), layoutMode);
      for (const posture of ['open', 'openUpright']) for (const stale of [false, true]) {
        await fold('closed');
        await fold(posture, stale);
        const what = `${posture}, ${layoutMode}${stale ? ', the window at its old size' : ''}`;
        const list = await bounds(page.locator('[data-mail-list]'));
        const reader = await page.locator('[data-mail-reader]').isVisible() && await bounds(page.locator('[data-mail-reader]'));
        check(list.width >= 300 && list.width <= 392, `${what}: the list is ${list.width}pt wide`);
        check(reader && reader.x >= list.right - 1 && reader.y === list.y && reader.width >= 250, `${what}: no reader beside the list (${JSON.stringify(reader)})`);
      }
      await fold('closed');
      check(!await page.locator('[data-mail-reader]').isVisible(), `closed, ${layoutMode}: a reader beside the list`);
    }
    await checkHole('the list');
    // Open and upright the band behind the clock carries the list's color over the list.
    await fold('openUpright');
    const listWidth = (await bounds(page.locator('[data-mail-list]'))).width;
    const band = await page.locator('#root').evaluate((el) => getComputedStyle(el).backgroundSize);
    check(band.includes(`${listWidth}px 82px`), `openUpright: the band over the ${listWidth}pt list is ${band}`);

    // The drawer: its name in full, and on a low screen the footer scrolls with the rest, or
    // the accounts and folders start under it.
    await page.evaluate(async () => (await window.loadSettingsStore()).useSettingsStore.setState({ sidebarHidden: {} }));
    await page.locator('.duo-folders').tap();
    const drawer = page.locator('.compact-drawer');
    await drawer.waitFor();
    await checkHole('the drawer');
    for (const posture of ['closed', 'closedSide', 'open', 'openUpright']) {
      await fold(posture);
      const { height } = FOLDABLE[posture];
      const [brand, tools] = [await bounds(drawer.locator('.sidebar-brand')), await bounds(drawer.locator('.sidebar-header-tools'))];
      check(brand.right <= tools.x && await drawer.locator('.sidebar-brand').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${posture}: the drawer's name runs under its buttons`);
      const footer = await bounds(drawer.locator('.sidebar-footer'));
      const last = await bounds(drawer.locator('.sidebar-navigation-scroll > :last-child'));
      check(height > 700 || footer.y >= last.y, `${posture}: the drawer's footer stays at ${footer.y}, over the folders at ${last.y}`);
      const [scheduled, insights] = await Promise.all(['sidebar-scheduled-btn', 'open-insights'].map((id) =>
        drawer.getByTestId(id).locator('span', { hasText: /\S/ }).evaluate((el) => getComputedStyle(el).fontSize)));
      check(scheduled === insights, `${posture}: Scheduled is ${scheduled}, Insights ${insights}`);
    }
    await drawer.locator('.sidebar-collapse-toggle').tap();
    await drawer.waitFor({ state: 'hidden' });

    // The wheel at a row's button, beside the clock: all of it on screen.
    await fold('closed');
    await page.getByTestId('email-row').nth(1).getByRole('button', { name: 'Quick actions' }).tap();
    await page.waitForTimeout(300);
    const wheel = await bounds(page.locator('.quick-actions-radial'));
    check(wheel.x >= 0 && wheel.right <= 466 - 84, `The wheel runs from ${wheel.x} to ${wheel.right}`);
    await page.keyboard.press('Escape');
    await page.locator('.quick-actions-radial').waitFor({ state: 'hidden' });

    // A letter being written keeps its text and its buttons through a fold, both ways.
    // Two quick taps are one new message, the first time too, while its code still loads.
    await page.getByTestId('duo-compose').dblclick();
    const opened = page.getByTestId('compose-subject');
    await opened.first().waitFor();
    await page.waitForTimeout(300);
    check(await opened.count() === 1, `Two taps on Compose opened ${await opened.count()} messages`);
    while (await opened.count() > 1) {
      await page.getByTestId('compose-close').last().evaluate((el) => el.click());
      await page.waitForTimeout(300);
    }
    // Folded or unfolded while To is typed in with a hardware keyboard: the page ends the typing and
    // takes To's focus once more to put the keyboard's bar away (phoneViewport.js). Subject tapped
    // before that keeps its letters, and so does one tapped in the middle of it.
    for (const during of [false, true]) for (const posture of ['open', 'closed']) {
      const to = page.getByTestId('compose-to');
      await to.tap();
      await page.keyboard.press('Shift');
      await page.locator('html[data-key-bar]').waitFor();
      await page.evaluate(() => {
        const field = document.querySelector('[data-testid="compose-to"]');
        window.refocused = false;
        window.addEventListener('resize', () => field.addEventListener('focus', () => { window.refocused = true; }, { once: true }), { once: true });
      });
      await fold(posture);
      assert.ok(await to.evaluate((el) => document.activeElement !== el), 'A fold ends the typing');
      if (during) await page.waitForFunction(() => window.refocused, null, { polling: 'raf' });
      await typeSubject(page, `Subject tapped ${during ? 'while To had the focus back' : 'right'} after the turn to ${posture}`);
      if (!during) assert.equal(await page.evaluate(() => window.refocused), false, 'To took the focus from Subject');
      await opened.fill('');
    }
    await opened.fill('Half written');
    await checkHole('a letter');
    for (const posture of ['open', 'openUpright', 'closedSide', 'closed', 'open']) {
      await fold(posture);
      assert.equal(await page.getByTestId('compose-subject').inputValue(), 'Half written');
      const { width } = FOLDABLE[posture];
      for (const id of ['compose-close', 'compose-minimize']) {
        const covered = await page.getByTestId(id).evaluate((el) => {
          const box = el.getBoundingClientRect();
          return [0.25, 0.5, 0.75].flatMap((share) => {
            const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height * share);
            return el.contains(top) ? [] : [top?.className || String(top)];
          });
        });
        check(!covered.length, `${posture}: ${id} lies under ${covered}`);
      }
      if (posture !== 'closedSide') for (const id of ['compose-to', 'compose-subject']) {
        const field = await bounds(page.getByTestId(id));
        check(field.y > clock || field.right <= width - FOLDABLE[posture].rail, `${posture}: ${id} runs under the clock, to ${field.right}`);
        // Upright the clock is above: no empty strip down the side.
        if (posture === 'openUpright' && id === 'compose-subject') check(field.right > width - 60, `${posture}: ${id} stops at ${field.right} of ${width}`);
      }
    }

    // Minimized, it leaves the strip's own Compose to press.
    await page.getByTestId('compose-minimize').click({ force: true, position: { x: 24, y: 40 } });
    await page.locator('.duo-rail').waitFor();
    for (const posture of ['open', 'closedSide', 'openUpright', 'closed']) {
      await fold(posture);
      const bubble = await bounds(page.locator('[data-minimized-stack]'));
      const strip = await bounds(page.locator('.duo-rail'));
      check(bubble.x >= 0 && bubble.right <= strip.x, `${posture}: the minimized letter ends at ${bubble.right}, over the strip at ${strip.x}`);
    }

    // An email over the whole open screen: a swipe back brings the list, the email stays.
    await fold('open');
    await page.getByTestId('email-row').first().tap();
    await page.getByTestId('duo-expand').tap();
    await page.locator('[data-mail-list]').waitFor({ state: 'hidden' });
    const swiped = await swipeBack(page, 3, 300).then(() => page.locator('[data-mail-list]').waitFor()).then(() => true, () => false);
    check(swiped, 'A swipe back left the expanded email in place');
    check(await page.locator('[data-mail-reader]').isVisible(), 'A swipe back closed the email instead');
    await checkHole('an email');
    await fold('closed');
    await page.getByTestId('duo-expand').tap();
    await page.locator('.duo-folders').waitFor();

    // The pages with a top bar of their own: what is under it keeps clear of the clock too.
    for (const name of ['notes', 'insights']) {
      await fold('closed');
      await page.locator('.duo-folders, .compact-actions [aria-haspopup="dialog"]').first().tap();
      await page.locator('.compact-drawer').getByTestId(`open-${name}`).tap();
      await page.locator('.compact-drawer').waitFor({ state: 'hidden' });
      const refresh = page.getByTestId(`${name}-refresh`);
      await refresh.waitFor();
      for (const posture of ['closed', 'open', 'openUpright']) {
        await fold(posture);
        const { width, rail } = FOLDABLE[posture];
        const box = await bounds(refresh);
        check(box.y > clock || box.right <= width - rail, `${posture}: Refresh of ${name} runs under the clock, to ${box.right}`);
        const gear = await bounds(page.locator('.compact-actions').getByRole('button', { name: 'Settings' }));
        check(gear.right <= width - rail && gear.right > width - rail - 60, `${posture}: the top bar of ${name} ends at ${gear.right}`);
        // The rail's piece of the top bar is there with the rail only: upright it was a stray patch.
        const patch = await page.locator('#root').evaluate((el) => getComputedStyle(el).backgroundSize.includes('84px'));
        check(patch === !!rail, `${posture}: ${name} ${patch ? 'draws' : 'lacks'} the top bar's piece beside the clock`);
      }
      await checkHole(name);
    }
    await fold('closed');
    await page.locator('.compact-actions [aria-haspopup="dialog"]').tap();
    await page.locator('.compact-drawer [aria-label="Work"] .sidebar-group-open').tap();
    await page.locator('.duo-rail').waitFor();

    // Settings looks the same open as folded: its rows in cards, no word broken in two.
    const settings = page.getByTestId('settings-page');
    const entry = (name) => settings.locator('.settings-nav-item', { hasText: name }).first();
    const back = () => settings.getByRole('button', { name: 'Back', exact: true }).tap();
    await page.locator('.duo-rail').getByRole('button', { name: 'Settings' }).tap();
    for (const posture of ['closed', 'open', 'openUpright']) {
      await fold(posture);
      const bare = () => settings.locator('.settings-row-group:visible').evaluateAll((groups) =>
        groups.filter((el) => parseFloat(getComputedStyle(el).borderTopWidth) === 0).length);
      check(await bare() === 0, `${posture}: ${await bare()} groups of settings have no card`);
      const edges = await settings.locator('.settings-search:visible, .settings-mode-toggle:visible, .settings-row-group:visible')
        .evaluateAll((els) => [...new Set(els.map((el) => { const box = el.getBoundingClientRect(); return `${box.left}-${box.right}`; }))]);
      check(edges.length === 1, `${posture}: the search, the switch and the cards are not in line: ${edges}`);
      await entry('Appearance').tap();
      await entry('Colors').waitFor();
      check(await bare() === 0, `${posture}: the Appearance rows have no card`);
      await back();
      await entry('Unsubscribe').tap();
      const broken = await settings.locator('.unsubscribe-table').first().evaluate((table) =>
        [...table.querySelectorAll('th, td:last-child button')].filter((el) => el.checkVisibility()).flatMap((el) => {
          const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const words = [];
          while (walk.nextNode()) for (const { 0: word, index } of walk.currentNode.data.matchAll(/\S+/g)) {
            const range = document.createRange();
            range.setStart(walk.currentNode, index);
            range.setEnd(walk.currentNode, index + word.length);
            if (range.getClientRects().length > 1) words.push(word);
          }
          return words;
        }));
      check(!broken.length, `${posture}: broken in two: ${broken}`);
      check(await settings.locator('.unsubscribe-table').first().evaluate((el) =>
        el.getBoundingClientRect().right <= el.parentElement.getBoundingClientRect().right), `${posture}: the table is wider than its card`);
      if (posture !== 'open') {
        // Unsubscribe stands beside the sender, in line with the card's text, not on a row of its own.
        const off = await settings.locator('[data-testid="unsubscribe-senders"]').evaluate((table) => {
          const { left, right } = table.getBoundingClientRect();
          return [...table.querySelectorAll('tr[data-sender]')].map((row) => {
            const sender = row.querySelector('td').getBoundingClientRect();
            const name = row.querySelector('td > :first-child').getBoundingClientRect();
            const button = row.querySelector('[data-testid="unsubscribe-sender"]').getBoundingClientRect();
            return { beside: button.top < sender.bottom && button.left >= sender.right, start: name.left - left, end: right - button.right };
          }).filter(({ beside, start, end }) => !beside || Math.abs(start) > 1 || Math.abs(end) > 1);
        });
        check(!off.length, `${posture}: Unsubscribe is not beside its sender: ${JSON.stringify(off)}`);
      }
      await back();
    }

    // No account yet: no top bar, so no piece of one in the rail either.
    await page.addInitScript(() => {
      let shell;
      Object.defineProperty(window, '__TAURI__', { configurable: true, get: () => shell, set(value) {
        shell = value;
        let { invoke } = value.core;
        const first = async (command, args) => {
          const reply = await invoke(command, args);
          if (args?.method === 'mobile.accounts.list') return { accounts: [] };
          return reply;
        };
        // The fixture puts its own call over this one: its settings are the ones to change.
        Object.defineProperty(value.core, 'invoke', { configurable: true, get: () => first, set(next) {
          const outer = next;
          Object.defineProperty(value.core, 'invoke', { configurable: true, writable: true, value: async (command, args) => {
            const reply = await outer(command, args);
            return args?.method === 'mobile.settings.get' ? { ...reply, onboardingComplete: !location.search.includes('tour') } : reply;
          } });
        } });
      } });
    });
    await page.goto(url);
    await page.getByRole('button', { name: 'Add Your First Account' }).waitFor();
    check(!(await page.locator('#root').evaluate((el) => getComputedStyle(el).backgroundSize)).includes('84px'), 'The welcome screen draws a top bar in the rail');
    await fold('openUpright');
    check(await page.locator('#root').evaluate((el) => getComputedStyle(el).backgroundImage) === 'none', 'The welcome screen draws a band behind the clock');
    await page.goto(url + '?tour');
    await page.getByTestId('onboarding-skip').waitFor();
    for (const posture of ['closed', 'open', 'openUpright']) {
      await fold(posture);
      const skip = await bounds(page.getByTestId('onboarding-skip'));
      check(skip.right <= FOLDABLE[posture].width - FOLDABLE[posture].rail, `${posture}: Skip tour runs under the clock, to ${skip.right}`);
    }
    assert.deepEqual(failures, []);
    console.log('Passed phone folding');
  } finally {
    await context.close();
  }
}

const phone = await servePhone();
const { url } = phone;
let browser;
try {
  browser = await chromium.launch();
  await checkFolding(browser, url);
  await checkPhone(browser, url, 466, 678, 'closed');
  await checkPhone(browser, url, 951, 669, 'open');
  await checkPhone(browser, url, 375, 667, 'regular');
  await checkPhone(browser, url, 678, 466, 'closed');
  await checkPhone(browser, url, 669, 951, 'open');
} finally {
  await browser?.close();
  await phone.close();
}
