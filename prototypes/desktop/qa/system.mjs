// Run against the packaged browser prototype. Each device has its own disposable profile.
import { createRequire } from 'node:module';
import { writeFileSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.URL || 'http://127.0.0.1:5197/App/';
const output = process.env.OUTPUT || join(tmpdir(), 'df98-system.json');
const devices = (process.env.DEVICES || 'desktop iphone ipad fold-open fold-closed').split(' ');
const only = process.env.ONLY?.split(' ');
const records = [];
const JSZip = createRequire(import.meta.url)('jszip');
const seq = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const result = () => writeFileSync(output, JSON.stringify(records, null, 2));
const browser = await chromium.launch();
try {
  await Promise.all(devices.map(run));
} finally {
  await browser.close();
  result();
}
const errors = records.filter((r) => r.status === 'failed');
console.log(records.length, 'checks', errors.length, 'failed');
if (errors.length) process.exitCode = 1;

async function run(device) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: device === 'ipad' ? 1360 : 940 },
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(8000);
  const dialogs = [];
  page.on('pageerror', (err) => console.warn(device, err.message));
  page.on('dialog', async (d) => {
    dialogs.push(d.message());
    await d.accept();
  });
  page.on('console', (m) => {
    if (m.type() === 'error') console.warn(device, m.text().slice(0, 160));
  });
  const f = page.frameLocator('iframe[title=MailVault]');
  const c = f.getByTestId('settings-content');
  const lab = f.locator('.lab-stack');
  const desk = device === 'desktop';
  const by = (role, name, loc = f) => loc.getByRole(role, { name, exact: typeof name === 'string' });
  const btn = (name, loc = c) => by('button', name, loc).first();
  const click = (name, loc) => btn(name, loc).click();
  const show = (name, loc = c) =>
    loc
      .getByText(name, { exact: typeof name === 'string' })
      .first()
      .waitFor();
  const wait = (ms) => page.waitForTimeout(ms);
  const snapshot = () => f.locator('body').evaluate(() => window.__MAILVAULT_DEMO__.backend.exportState());
  const flush = () => f.locator('body').evaluate(() => window.__MAILVAULT_DEMO__.flush());
  async function check(fn, message = 'Expected state did not appear', ms = 5200) {
    const until = Date.now() + ms;
    do {
      if (await fn()) return;
      await wait(100);
    } while (Date.now() < until);
    throw new Error(message);
  }
  async function open(path) {
    if (page.url() !== 'about:blank') await flush();
    const [tab, section = ''] = path.split(':');
    const test = path.startsWith('+');
    await page.goto(
      url +
        'mobile.html?device=' +
        device +
        '&' +
        (test ? 'test=' + tab.slice(1) : 'settings=' + tab + '&section=' + section),
    );
    await (test ? lab : c).waitFor({ timeout: 15000 });
    await wait(300);
  }
  let pending;
  function log(ids, detail, status = 'passed') {
    for (const n of [ids].flat()) {
      if (!pending.delete(n)) throw new Error('Duplicate or unknown setting ' + n);
      records.push({ device, id: 'S' + n, status, detail });
    }
    result();
  }
  async function group(path, ids, fn) {
    if (only && !only.includes(path)) return;
    pending = new Set(ids);
    console.log(device, path);
    try {
      await open(path);
      await fn();
      assert.equal(pending.size, 0, 'Unrecorded options');
    } catch (e) {
      console.log(
        device,
        path,
        [...pending],
        e.message.slice(0, 3000),
        e.stack
          .split('\n')
          .filter((l) => l.includes('system.mjs'))
          .slice(-4),
      );
      log([...pending], e.message.split('\n')[0], 'failed');
      // Beside the results, so CI uploads it.
      const shot = 'system-' + device + '-' + path.replace(/\W/g, '-') + '.png';
      await page.screenshot({ path: join(dirname(output), shot), timeout: 3000 }).catch(() => {});
    }
  }
  const gate = async (ids, title) => {
    await show(title + ' is available in MailVault on desktop');
    log(ids, title + ' shows a desktop-only notice.', 'unavailable');
  };
  const sw = (name, n = 0) => c.locator('input[aria-label="' + name + '"]').nth(n);
  async function flip(name, n = 0) {
    const toggle = sw(name, n);
    const target = !(await toggle.isChecked());
    await toggle.press('Space');
    await check(async () => (await toggle.isChecked()) === target, 'Could not switch ' + name);
    return target;
  }
  async function toggles(path, items) {
    const changes = [];
    for (const [id, name, count = 1] of items) {
      for (let i = 0; i < count; i++) changes.push([id, name, i, await flip(name, i)]);
    }
    await open(path);
    for (const [id, name, count = 1] of items) {
      for (const [, key, i, value] of changes.filter(([n]) => n === id))
        assert.equal(await sw(key, i).isChecked(), value, key + ' did not persist');
      log(
        id,
        'Changed ' +
          name +
          (count > 1 ? ' for all ' + count + ' accounts' : '') +
          ' and verified the value after reloading.',
      );
    }
  }
  async function choice(name, value, loc = c) {
    await loc
      .locator('button[aria-label="' + name + '"]')
      .first()
      .click();
    await by('option', value).first().click();
  }
  async function radio(name) {
    await c
      .locator('label')
      .filter({ hasText: name })
      .filter({ has: f.locator('input[type=radio]') })
      .first()
      .click();
  }
  await group('daemon', [110, 111], async () => {
    // The phone runs its engine in the app: no helper, and no list of the helper's queue.
    if (!desk) {
      await show('Unfinished server actions is available in MailVault on desktop');
      assert.equal(await btn('Retry now').count(), 0);
      assert.equal(await sw('Keep running in the background').count(), 0);
      log(110, 'The desktop helper queue is replaced by its desktop notice on this device.', 'unavailable');
      return log(111, 'Desktop background helper switch is absent on this device.', 'unavailable');
    }
    await click('Show messages');
    await show(/November catalogue/);
    await click('Retry now');
    await check(
      async () => !(await snapshot()).desktopSettings.system.pending,
      'Retry left a pending operation',
    );
    await open('daemon');
    assert.ok(await btn('Retry now').isDisabled());
    log(
      110,
      'Retried a partially failed operation and confirmed the queue stayed empty after reload.',
      'simulated',
    );
    const name = 'Keep running in the background';
    await flip(name);
    await open('daemon');
    assert.ok(await sw(name).isChecked());
    await click('Preview a request for approval');
    await click('Approve in demo');
    await show('Preview a request for approval');
    assert.deepEqual((await snapshot()).desktopSettings.system.autostart, {
      enabled: true,
      needsApproval: false,
      supported: true,
    });
    log(111, 'Enabled the background helper and accepted its sample approval request.', 'simulated');
  });
  await group('security', [126, 127, 128], () =>
    toggles('security', [
      [127, 'Click Confirmation'],
      [128, 'Ask before loading external content'],
      [126, 'Link Safety Scanning'],
    ]),
  );
  await group('tracking', [185], async () => {
    const control = 'Block tracking pixels';
    for (let i = 0; i < 2; i++) {
      const active = await flip(control);
      const notice = active ? /Blocking is on/ : /Blocking is off/;
      await show(notice);
      await open('tracking');
      assert.equal(await sw(control).isChecked(), active);
      await show(notice);
    }
    log(185, 'Turned tracker blocking off and on and verified the protection status after each reload.');
  });
  await group('encryption', [129, 130, 131], async () => {
    await click('Use sample key');
    assert.equal(await c.locator('textarea').inputValue(), 'Sample key');
    const pass = (label) => choice('Sample passphrase', label);
    await pass('Incorrect sample');
    await click('Import key');
    await c.getByRole('alert').waitFor();
    assert.equal(await c.getByTestId('pgp-key-row').count(), 1);
    await pass('Matching sample');
    await click('Import key');
    await show(/Sample 2 </);
    await open('encryption');
    await show(/Sample 2 </);
    log(129, 'Imported a fictional key and reloaded the key list.', 'simulated');
    log(130, 'Verified rejection of a mismatched sample and acceptance of a matching one.', 'simulated');
    await click('Remove key');
    await open('encryption');
    assert.equal(await c.getByTestId('pgp-key-row').count(), 1);
    await show(/Sample 2 </);
    log(131, 'Removed only the chosen key and verified the second survived reload.', 'simulated');
  });
  await group('encryption', [209, 210], async () => {
    for (const [n, name] of [[209, 'Hide the subject of encrypted mail'], [210, 'Check for withdrawn certificates']]) {
      await flip(name);
      await open('encryption');
      assert.equal(await sw(name).isChecked(), true);
      log(n, 'Turned it on and reloaded; it stayed on.', 'simulated');
      await flip(name);
    }
  });
  await group('encryption', [206, 207, 208], async () => {
    const mine = c.getByTestId('smime-identity-row');
    await click('Use sample certificate');
    await click('Import certificate');
    await c.getByRole('alert').waitFor();
    await choice('Sample certificate password', 'Matching sample');
    await click('Import certificate');
    await mine.nth(1).waitFor();
    await open('encryption');
    await mine.nth(1).waitFor();
    log(206, 'Imported a sample certificate and reloaded the list.', 'simulated');
    log(207, 'Verified rejection of a wrong file password and acceptance of the matching one.', 'simulated');
    await c.getByRole('button', { name: 'Remove certificate' }).first().click();
    await open('encryption');
    await mine.waitFor();
    log(208, 'Removed only the chosen certificate and verified the other survived reload.', 'simulated');
  });
  await group('data-usage', seq(160, 164), async () => {
    const names = ['Daily download limit (MB)', 'Daily upload limit (MB)'];
    await sw(names[0]).fill('0.2');
    await sw(names[0]).blur();
    await show(/Daily download usage is/);
    await flip('Pause background downloads at daily limit');
    await show(/Sample background downloads are paused/);
    await open('data-usage');
    assert.equal(await sw(names[0]).inputValue(), '0.2');
    await show(/Sample background downloads are paused/);
    if (desk) {
      await open('backup:schedule');
      await c.getByTestId('backup-now-button').first().click();
      await show(/Sample backup paused at the daily download limit/);
      await open('data-usage');
    }
    await flip('Pause background downloads at daily limit');
    await show(/Daily download usage is/);
    await flip('Warn when nearing daily limit');
    await check(
      async () => !(await c.getByText(/Daily download usage is/).count()),
      'Limit warning remained after disabling',
    );
    await flip('Warn when nearing daily limit');
    for (const [j, key] of names.entries()) {
      for (let i = 0; i < 5; i++) {
        const field = sw(key, i);
        await field.fill(String(12 + 10 * j + i));
        await field.blur();
      }
    }
    await open('data-usage');
    for (const [j, key] of names.entries()) {
      for (let i = 0; i < 5; i++) assert.equal(await sw(key, i).inputValue(), String(12 + 10 * j + i), key);
      log(161 + j, 'Set different ' + key + ' values on five accounts and checked each after reload.');
    }
    await show(/Today vs daily limit/);
    // A finger has no hover: the phone offers no such switch.
    if (!desk) {
      assert.equal(await sw('Show usage on hover').count(), 0);
      log(160, 'The usage on hover switch is absent on this device.', 'unavailable');
    }
    await toggles('data-usage', [
      ...(desk ? [[160, 'Show usage on hover']] : []),
      [163, 'Warn when nearing daily limit', 5],
      [164, 'Pause background downloads at daily limit', 5],
    ]);
  });
  await group('logs', [165, 166], async () => {
    await radio('Verbose');
    await click('Refresh');
    await show(/rowan@primecut/);
    await open('logs');
    assert.ok(await c.locator('input[type=radio]').nth(1).isChecked());
    if (desk) {
      const [file] = await Promise.all([page.waitForEvent('download'), click('Export')]);
      assert.match(readFileSync(await file.path(), 'utf8'), /rowan@primecut/);
    }
    await radio('Standard');
    await click('Refresh');
    assert.doesNotMatch(await c.innerText(), /rowan@primecut/);
    log(165, 'Verified verbosity persists and standard mode redacts the sample address.', 'simulated');
    await click('Clear');
    await by('button', 'Clear log', f.getByRole('alertdialog')).click();
    await show('No logs available');
    await open('logs');
    await show('No logs available');
    log(166, 'Cleared the diagnostic log and verified it stayed empty after reload.', 'simulated');
  });
  await group('network-activity', seq(186, 192), async () => {
    const rows = c.locator('tbody tr');
    async function expectRows(n, pattern) {
      await check(async () => (await rows.count()) === n, 'Expected ' + n + ' rows of network activity.');
      for (const row of await rows.allInnerTexts()) assert.match(row, pattern);
    }
    await click('Pause');
    await click('Resume');
    await choice('Protocol', 'SMTP');
    await expectRows(1, /SMTP/);
    await choice('Protocol', 'All protocols');
    log(186, 'Filtered network activity to one SMTP session and reset the protocol.');
    await choice('Purpose', 'Sync');
    await expectRows(3, /Sync/);
    await choice('Purpose', 'All purposes');
    log(187, 'Filtered network activity to three sync sessions and reset purpose.');
    const account = c.getByTestId('net-activity-account');
    await account.fill('family');
    await by('option', /family@marsh/)
      .first()
      .click();
    await expectRows(1, /family@marsh/);
    log(188, 'Restricted the table to the family account and checked the address.');
    await open('network-activity');
    await choice('Time range', 'Last hour');
    await expectRows(5, /example/);
    await choice('Time range', 'Last 7 days');
    await expectRows(9, /example/);
    log(190, 'Changed the time range and verified distinct counts for the last hour and week.');
    await c.locator('path[data-country="DE"]').click();
    await expectRows(2, /\.de\.example/);
    await c.getByTestId('net-country-filter').locator('button').click();
    log(191, 'Selected Germany on the map and verified only two German hosts remained.');
    await c.getByTestId('net-map-country').filter({ hasText: 'Sweden' }).click();
    await expectRows(1, /imap.se.example/);
    await c.getByTestId('net-map-country').filter({ hasText: 'Sweden' }).click();
    log(192, 'Selected Sweden from the country list, verified the Swedish host, then cleared it.');
    await choice('Keep history for', '24 hours');
    await open('network-activity');
    assert.equal((await snapshot()).desktopSettings.system.connections.length, 8);
    await expectRows(8, /example/);
    log(
      189,
      'Reduced retention to 24 hours and verified the oldest record was removed after reload.',
      'simulated',
    );
  });
  await group('storage', [121, 124, 125, 119], async () => {
    const state = await snapshot();
    const count = desk
      ? state.messages.filter((m) => m.vaultPresent).length
      : await c
          .locator('[data-mv-offline-account]')
          .evaluateAll((accounts) =>
            accounts.reduce((total, account) => total + Number(account.dataset.offline), 0),
          );
    assert.ok(count > 0);
    await show(new RegExp(count + ' emails on this device'));
    log(
      121,
      desk
        ? 'Compared displayed saved email count with all ' + count + ' messages in the sample vault.'
        : 'Verified storage usage against the sum of the offline messages across the five accounts.',
      'simulated',
    );
    if (desk) {
      await click('Clear Cache');
      await click('Confirm');
      await show(/Cleared [0-9]+ cached emails/);
      assert.equal((await snapshot()).messages.filter((m) => m.vaultPresent).length, count);
    }
    await choice('Keep deleted emails for', '14 days');
    await open('storage');
    assert.match(await c.getByTestId('deleted-retention').innerText(), /14 days/);
    log(125, 'Changed deleted mail retention to 14 days and verified it after reload.');
    await click('Recover to server');
    await check(
      async () => (await c.getByText('Studio paper samples').count()) === 0,
      'Recovered mail stayed in the bin',
    );
    await click('Delete now');
    await open('storage');
    const changed = await snapshot();
    assert.equal(changed.desktopSettings.workflows.deleted.length, 0);
    assert.ok(changed.messages.some((m) => m.subject === 'Studio paper samples' && m.serverPresent));
    log(
      124,
      'Recovered one message to the sample server and discarded a second. Verified both outcomes after reload.',
      'simulated',
    );
    if (!desk) {
      assert.equal(await btn('Choose Studio USB').count(), 0);
      assert.equal(await btn('Use default').count(), 0);
      return gate(119, 'Advanced: Custom Storage Folder');
    }
    await click('Choose Studio USB');
    await show('Studio USB / MailVault');
    await open('storage');
    await show('Studio USB / MailVault');
    await click('Use default');
    await show('Browser storage (default)');
    log(
      119,
      'Selected a simulated folder, verified persistence and switched back to the default.',
      'simulated',
    );
  });
  await group('storage:search-index', seq(112, 118), async () => {
    if (!desk) {
      await c.getByTestId('search-index-status').waitFor();
      const local = async (term, expected, scope = 'local') => {
        await flush();
        await page.goto(url + 'mobile.html?device=' + device + '&panel=search&thread=none&source=' + scope);
        const input = f.getByTestId('mail-search-input');
        await input.fill(term);
        await input.press('Enter');
        await f
          .getByTestId('search-count')
          .filter({ hasText: expected + ' match' })
          .waitFor();
        if (scope === 'local') await show(/\bOffline\b/, f.getByTestId('search-scope'));
      };
      const accounts = c.locator('[data-mv-offline-account]');
      const radios = (i) => accounts.nth(i).locator('input[type=radio]');
      const value = async (i) =>
        await radios(i).evaluateAll((inputs) => inputs.findIndex((input) => input.checked));
      const loaded = async () => Number(await accounts.first().getAttribute('data-offline'));
      const duration = async (i) => {
        await radios(0).nth(i).press('Space');
        await check(async () => (await value(0)) === i);
      };
      assert.equal(await accounts.count(), 5);
      const initial = await loaded();
      assert.equal(await value(0), 1);
      const download = 'Download in the background';
      assert.equal(await flip(download), false);
      for (const n of [0, 1, 2, 3, 4]) await duration(n);
      await open('storage');
      assert.equal(await sw(download).isChecked(), false);
      assert.equal(await value(0), 4);
      assert.equal(await value(1), 1);
      assert.equal(await loaded(), initial);
      await c.locator('[data-mv-download-now]').click();
      const completed = async () => {
        await c.locator('[data-mv-download-status=running]').waitFor();
        await c.locator('[data-mv-download-status=complete]').waitFor();
      };
      await completed();
      const all = await loaded();
      assert.ok(all > initial);
      await open('storage');
      assert.equal(await loaded(), all);
      await duration(0);
      assert.equal(await loaded(), initial);
      await duration(3);
      assert.equal(await flip(download), true);
      await completed();
      assert.ok((await loaded()) > initial && (await loaded()) < all);
      log(
        118,
        'Tried all five ranges on one account, preserved another, checked persistence, manual and background download, and verified the offline message totals changed.',
        'simulated',
      );

      const status = c.getByTestId('search-index-status');
      const before = await status.innerText();
      await c.getByTestId('search-index-rebuild').click();
      await c.locator('#settings-search-index [role=progressbar]').waitFor();
      await status.filter({ hasNotText: before }).waitFor();
      await status.filter({ hasText: before }).waitFor();
      log(
        115,
        'Started the offline index rebuild and verified progress and return to the correct message and byte totals.',
        'simulated',
      );

      for (const [id, label, term, count] of [
        [112, 'Index message bodies', 'warmer', 5],
        [113, 'Index attachment text', 'cobblestone', 1],
      ]) {
        assert.equal(await flip(label), false);
        await local(term, 0);
        if (id === 112) await local(term, count, 'all');
        await open('storage');
        assert.equal(await sw(label).isChecked(), false);
        assert.equal(await flip(label), true);
        await local(term, count);
        await open('storage');
        assert.equal(await sw(label).isChecked(), true);
        log(
          id,
          id === 112
            ? 'Disabled body indexing. Offline searches lost all five body matches, while All still found them. Restored indexing and verified the five results returned.'
            : 'Disabled attachment indexing and verified that a term unique to directions.txt disappeared from Offline search. Turned it back on and found the Harbour House email.',
          'simulated',
        );
      }
      const images = 'Recognize text in images';
      await c.locator('[data-mv-image-recognition=vision]').waitFor();
      assert.equal(await flip(images), false);
      await local('marigold', 0);
      await open('storage');
      assert.equal(await sw(images).isChecked(), false);
      assert.equal(await flip(images), true);
      await local('marigold', 1);
      await show('Harbour House', f.locator('.ios-mail'));
      await f.locator('.ios-mail').getByText('Harbour House', { exact: true }).first().click();
      await show('room-card.png', f);
      await f.getByTestId('attachment-preview').last().click();
      const recognize = f.getByTestId('attachment-viewer-recognize');
      if ((await recognize.getAttribute('aria-pressed')) !== 'true') await recognize.click();
      await f.getByTestId('attachment-ocr-line').filter({ hasText: 'Marigold Suite' }).waitFor();
      const toolbar = f.locator('.attachment-preview-header [role=toolbar]');
      assert(await toolbar.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await recognize.click();
      await f.getByTestId('attachment-ocr-layer').waitFor({ state: 'detached' });
      await f.getByTestId('attachment-preview-close').click();
      await f.getByTestId('attachment-preview-dialog').waitFor({ state: 'detached' });
      await open('storage');
      assert(await sw(images).isChecked());
      await flip('Index attachment text');
      assert(await sw(images).isDisabled());
      await local('marigold', 0);
      await open('storage');
      await flip('Index attachment text');
      assert(await sw(images).isChecked());
      log(
        114,
        'Found “marigold” only with image and attachment indexing on. Opened the room card and verified that turning off its selectable text left the search preference on after reload.',
        'simulated',
      );

      const concurrency = 'Mailboxes searched at once';
      for (const limit of [1, 2, 3, 4, 5]) {
        await choice(concurrency, String(limit));
        await local('warmer', 5, 'all');
        await f.getByTestId('search-count').click();
        const batches = f.getByTestId('mobile-search-batches');
        assert.equal(await batches.getAttribute('data-limit'), String(limit));
        const count = Math.ceil(15 / limit); // five accounts, three folders each
        assert.equal(
          await batches.innerText(),
          '15 mailboxes · ' + count + ' batches',
        );
        await open('storage');
        assert.equal((await c.getByTestId('search-mailbox-concurrency').innerText()).trim(), String(limit));
      }
      log(
        116,
        'Changed all five limits and verified the same five matches in fifteen, eight, five, four and three batches across fifteen mailboxes. Confirmed each saved limit after reload.',
        'simulated',
      );

      const selectMode = async (label, mode) => {
        await radio(label);
        await c.locator('[data-mode="' + mode + '"]').waitFor();
      };
      await selectMode('On Demand', 'onDemand');
      await local('warmer', 0);
      await local('warmer', 5, 'all');
      await open('storage');
      assert.equal(await c.getByTestId('download-mode').getAttribute('data-mode'), 'onDemand');
      await selectMode('Index Only', 'indexOnly');
      assert.equal(await loaded(), 0);
      assert.ok(Number(await accounts.first().getAttribute('data-indexed')) > 0);
      await local('warmer', 5);
      await open('storage');
      await selectMode('Hoarder', 'hoarder');
      await c.locator('[data-mv-download-now]').click();
      await completed();
      assert.equal(await loaded(), all);
      await selectMode('Keep Recent', 'keepRecent');
      await open('storage');
      await check(async () => (await value(0)) === 3, 'Keep Recent did not restore the saved year');
      assert.ok((await loaded()) < all);
      log(
        117,
        'Tried all four modes. On Demand left Server search working, Index Only found body matches with zero full copies, Hoarder downloaded all, and Keep Recent restored the saved year.',
        'simulated',
      );
      return;
    }
    for (const mode of ['On Demand', 'Index Only', 'Hoarder', 'Keep Recent']) {
      await radio(mode);
      assert.ok(await c.locator('label').filter({ hasText: mode }).first().locator('input').isChecked());
    }
    log(117, 'Changed through all four download modes and verified the checked mode.');
    await radio('1 year');
    await open('storage');
    assert.ok(await c.locator('input[type=radio]').nth(7).isChecked());
    log(118, 'Selected Keep Recent for one year and verified the interval after reload.');
    await choice('Mailboxes searched at once', '5');
    await open('storage');
    assert.equal((await c.getByTestId('search-mailbox-concurrency').innerText()).trim(), '5');
    log(116, 'Changed concurrent mailbox search to five and verified persistence.');
    await click('Rebuild index');
    await check(async () => (await snapshot()).desktopSettings.system.index.state === 'indexing');
    await check(
      async () => (await snapshot()).desktopSettings.system.index.complete,
      'Rebuilding search index did not finish.',
      12000,
    );
    log(115, 'Observed the index rebuild start and complete for sample mail.', 'simulated');
    await toggles('storage', [
      [114, 'Recognize text in images'],
      [113, 'Index attachment text'],
      [112, 'Index message bodies'],
    ]);
  });
  await group('storage:cleanup', [120], async () => {
    if (!desk) return gate(120, 'Auto-Cleanup');
    await click('Add Rule');
    await choice('Folder', 'Sent');
    await sw('Older than').fill('7');
    await choice('Action', /Archive locally/);
    await click('Add Rule');
    await open('storage');
    await show(/7 days/);
    const before = (await snapshot()).messages.filter(
      (m) => m.serverPresent && m.mailbox === 'Sent' && Date.parse(m.date) < Date.now() - 7 * 86400000,
    );
    await click('Run All Now');
    // It says how many first, and waits for a yes.
    if (before.length) await by('button', 'Run All Now', f.getByRole('alertdialog')).click();
    await show(/Last run/);
    const current = await snapshot();
    const last = current.desktopSettings.system.lastCleanup;
    assert.equal(last.deleted, before.length);
    assert.equal(last.archived, before.length);
    for (const original of before) {
      const changed = current.messages.find((m) => m.id === original.id);
      assert.ok(changed.vaultPresent && !changed.serverPresent);
    }
    log(
      120,
      'Ran a saved seven-day cleanup rule and verified ' +
        before.length +
        ' archived messages left the sample Sent folder.',
      'simulated',
    );
  });
  await group('storage:format', [122], async () => {
    if (!desk) {
      await show('Message format is available in MailVault on desktop');
      await open('+restore');
      await lab.locator('select').first().selectOption('convert');
      await click('Convert storage', lab);
      await show(/6 copies verified/, lab);
      return log(
        122,
        'Desktop setting gated. Verified six copies after a simulated storage conversion.',
        'simulated',
      );
    }
    await click('Convert');
    await click('Start conversion', f);
    await check(async () => (await snapshot()).desktopSettings.system.format.migration?.active);
    await check(
      async () => !(await snapshot()).desktopSettings.system.format.migration,
      'Conversion did not finish.',
      16000,
    );
    await open('storage');
    assert.equal((await snapshot()).desktopSettings.system.format.format, 'jmap');
    log(122, 'Converted the sample Maildir to JMAP and verified completed format after reload.', 'simulated');
  });
  await group('backup:config', [173, 175], async () => {
    if (!desk) return gate([173, 175], 'Backup & Restore');
    await show(/A backup saves every email in every folder/);
    await click('Choose Folder');
    await open('backup:config');
    await show('Change');
    log(175, 'Set an external sample backup folder and confirmed it remained selected.', 'simulated');
    await click('Move mail to another folder');
    await show('Studio USB / MailVault');
    await click('Use existing folder');
    await open('backup:config');
    await show('Travel USB / MailVault');
    await click(/^Open folder$/i);
    const savedCount = (await snapshot()).messages.filter((row) => row.vaultPresent).length;
    await show(new RegExp('Travel USB / MailVault · ' + savedCount + ' saved messages'));
    log(
      173,
      'Moved the vault, adopted another fictional folder, and verified the new location after reload.',
      'simulated',
    );
  });
  await group('backup:schedule', seq(176, 179), async () => {
    if (!desk) return gate(seq(176, 179), 'Backup & Restore');
    await flip('Automatic Backup');
    await open('backup:schedule');
    assert.ok(!(await sw('Automatic Backup').isChecked()));
    await flip('Automatic Backup');
    log(176, 'Disabled automatic backups, verified persistence, and re-enabled them.');
    await choice('Backup frequency', /At set hours/);
    const hour = c.locator('button[data-hour="11"]');
    await hour.click();
    await choice('Folders backed up at once', '4');
    await open('backup:schedule');
    assert.match(await c.locator('button[aria-label="Backup frequency"]').innerText(), /At set hours/);
    log(177, 'Switched from daily to scheduled hours and verified persistence.');
    assert.equal(await hour.getAttribute('aria-pressed'), 'true');
    log(178, 'Added an 11 o’clock backup and verified the selected hour survived reload.');
    assert.equal((await c.getByTestId('backup-mailbox-concurrency').innerText()).trim(), '4');
    log(179, 'Changed concurrent backup mailboxes to four and verified after reload.');
  });
  await group('time-capsule:config', [184], async () => {
    if (!desk) return gate(184, 'Time Capsule');
    const box = c.locator('input[type=checkbox]').first();
    const old = await box.isChecked();
    await box.press('Space');
    await open('time-capsule:config');
    assert.equal(await box.isChecked(), !old);
    if (old) await box.press('Space');
    await radio('Weekly');
    await open('time-capsule:config');
    assert.ok(await c.locator('input[type=radio]').last().isChecked());
    const before = (await snapshot()).timeCapsules.length;
    await open('backup:schedule');
    const account = c.getByTestId('backup-account-card').first();
    const accountId = await account.getAttribute('data-account-id');
    const backupNow = account.getByTestId('backup-now-button');
    const unsaved = async () =>
      (await snapshot()).messages.filter(
        (m) => m.accountId === accountId && m.serverPresent && !m.vaultPresent,
      ).length;
    assert.ok((await unsaved()) > 0, 'Backup test requires server-only messages');
    await backupNow.click();
    await check(
      async () => (await snapshot()).timeCapsules.length > before,
      'No automatic snapshot after a manual backup',
    );
    const after = (await snapshot()).timeCapsules.length;
    await check(async () => (await unsaved()) === 0, 'The backup missed server messages');
    await open('backup:schedule');
    await backupNow.click();
    await wait(800);
    assert.equal((await snapshot()).timeCapsules.length, after);
    log(
      184,
      'Toggled automatic snapshots, selected weekly, and verified two backups only created one snapshot.',
      'simulated',
    );
  });
  await group('cleanup:config', [182, 183], async () => {
    if (!desk) return gate([182, 183], 'Email Cleanup');
    await sw('Custom Categories').fill('Stationery');
    await click('Add rule for this category');
    await c.getByPlaceholder('booking.com').fill('papers.example');
    await click('Add');
    await open('cleanup:config');
    await show(/Stationery/i);
    log(182, 'Added a custom category with a domain rule and checked persistence.');
    await show(/papers.example/);
    const download = page.waitForEvent('download');
    await click('Export');
    const json = JSON.parse(readFileSync(await (await download).path(), 'utf8'));
    assert.ok(json.rules.some((r) => r.pattern.fromDomain === 'papers.example'));
    const picker = page.waitForEvent('filechooser');
    await click('Import');
    json.rules[0].pattern.fromDomain = 'labels.example';
    await (
      await picker
    ).setFiles({
      name: 'rules.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(json)),
    });
    await show(/labels.example/);
    await open('cleanup:config');
    await show(/labels.example/);
    log(183, 'Exported custom rules, imported a different sample rule, and verified it after reload.');
  });
  await group('backup:restore', seq(167, 172), async () => {
    if (!desk) {
      await show('Backup & Restore is available in MailVault on desktop');
      await open('+restore');
      await click('Create backup', lab);
      await click('Pause', lab);
      await click('Resume', lab);
      await show(/6 copies verified/, lab);
      log(
        168,
        'Desktop setting gated. Paused and resumed a test backup and verified six sample copies.',
        'simulated',
      );
      await lab.locator('select').first().selectOption('restore');
      await click('Restore snapshot', lab);
      await show(/5 copies verified · 1 skipped/, lab);
      log(
        169,
        'Desktop setting gated. Restored a sample snapshot and confirmed a duplicate was skipped.',
        'simulated',
      );
      log(
        167,
        'Desktop-only notice verified. The mobile simulation has no actual ZIP file transfer.',
        'unavailable',
      );
      await open('+import');
      await click('Import MBOX', lab);
      await show(/5 copies verified · 1 skipped/, lab);
      log(171, 'Desktop setting gated. Tested a simulated MBOX import with duplicate skipping.', 'simulated');
      await lab.locator('select').first().selectOption('export');
      await click('Export MBOX', lab);
      await show(/6 copies verified/, lab);
      log(170, 'Desktop setting gated. Verified six messages in the Test Center MBOX export.', 'simulated');
      return log(
        172,
        'The device shows a desktop-only notice for Outlook and Thunderbird imports.',
        'unavailable',
      );
    }
    const download = async (name) => {
      const [file] = await Promise.all([
        page.waitForEvent('download', { timeout: 10000 }),
        click(name).then(() => (name === 'Export Backup' ? click(/Choose a location/, f) : null)),
      ]);
      return readFileSync(await file.path());
    };
    const archive = await download('Export Backup');
    const zip = await JSZip.loadAsync(archive);
    const manifest = JSON.parse(await zip.file('manifest.json').async('text'));
    assert.equal(manifest.messages.length, (await snapshot()).messages.filter((m) => m.vaultPresent).length);
    assert.ok((await zip.file('messages/0.eml').async('text')).length);
    log(168, 'Downloaded a non-empty vault archive from the browser demo.', 'simulated');
    const before = (await snapshot()).messages.length;
    await click('Import Backup');
    await check(
      () => dialogs.some((msg) => msg.startsWith('Backup restored.')),
      'Expected a successful backup import',
    );
    const after = (await snapshot()).messages;
    assert.equal(after.length, before + 1);
    assert.ok(after.some((m) => m.subject === 'Imported sample archive' && m.vaultPresent));
    log(169, 'Restored a sample backup and verified the imported message in the vault.', 'simulated');
    log(167, 'Exercised both directions of the browser archive transfer with fictional data.', 'simulated');
    const mbox = await download('Export MBOX');
    assert.match(mbox.toString(), /^From /);
    log(170, 'Downloaded and read a sample MBOX file.', 'simulated');
    await click('Import MBOX');
    await click('Import', f);
    await check(
      async () => (await snapshot()).messages.length > after.length,
      'Did not find imported MBOX message',
    );
    log(171, 'Imported sample MBOX mail to an existing inbox and verified the new message.', 'simulated');
    for (const choice of [/Choose Outlook file/, /Choose Thunderbird profile/]) {
      await open('backup:restore');
      const count = (await snapshot()).messages.length;
      await click('Import from Outlook or Thunderbird');
      await click(choice, f);
      await click('Start import', f);
      await check(
        async () => (await snapshot()).messages.length > count,
        'Expected imported mail from ' + choice,
      );
    }
    log(
      172,
      'Imported one sample from Outlook and one from Thunderbird and checked both message counts.',
      'simulated',
    );
  });
  await group('migration', [193, 194], async () => {
    if (!desk) {
      await show('Migration is available in MailVault on desktop');
      await open('+restore');
      await lab.locator('select').first().selectOption('migrate');
      await click('Migrate account', lab);
      await show(/5 copies verified · 1 skipped/, lab);
      log(
        193,
        'Desktop settings gated. Simulated migration verified five copies and skipped one duplicate using the fixed sample source.',
        'simulated',
      );
      return log(
        194,
        'Verified desktop-only migration history. Test Center keeps the current result.',
        'unavailable',
      );
    }
    const accounts = c.locator('button[aria-pressed]');
    await accounts.nth(0).click();
    await click('Next');
    await check(async () => await accounts.nth(0).isDisabled(), 'The source was not blocked as destination');
    await accounts.nth(1).click();
    await click('Next');
    await show(/Clients\/Skewer/);
    await click('Next');
    log(193, 'Selected source and destination, checked self-migration was disabled, and loaded folders.');
    await click(/Start [Mm]igration/);
    await check(
      async () => (await snapshot()).migrationState?.status === 'completed',
      'Migration did not complete',
    );
    const migration = (await snapshot()).migrationState;
    assert.ok(migration.migrated_emails > 0);
    await open('migration');
    await show(/Completed/i);
    assert.match(await c.innerText(), /rowan.marsh@gmail.com/);
    log(
      194,
      'Migrated ' +
        migration.migrated_emails +
        ' fictional messages and verified completed history after reload.',
      'simulated',
    );
  });
  await group('portable', seq(195, 202), async () => {
    if (!desk) await show('Portable is available in MailVault on desktop');
    else {
      const field = (id) => c.getByTestId('portable-' + id);
      await click('Choose Studio USB');
      await field('copy-config').uncheck();
      assert.ok(await field('copy-mail').isDisabled());
      await field('copy-config').check();
      await field('copy-mail').uncheck();
      await field('copy-mail').check();
      await field('passphrase').selectOption('Orchard sample');
      await field('passphrase-confirm').selectOption('Pinecone sample');
      assert.ok(await field('create').isDisabled());
      await field('passphrase-confirm').selectOption('Orchard sample');
      await field('create').click();
      await field('done').waitFor();
      await click('Open sample drive');
      await lab.getByLabel('Current password').selectOption('1');
      await click('Unlock', lab);
      await show(/Running from Studio USB/, lab);
      await click('Reset sample drive', lab);
    }
    await open('+portable');
    const tap = (name) => click(name, lab);
    const pick = (name, v) => lab.getByLabel(name, { exact: true }).selectOption(v);
    const tick = (name) => lab.getByLabel(name, { exact: true });
    await pick('Destination', 'travel');
    await show(/Not enough space/, lab);
    await pick('Destination', '');
    await show(/Drive disconnected/, lab);
    await pick('Destination', 'studio');
    const suffix = desk
      ? ' Sample drive in Test Center.'
      : ' Verified desktop-only notice, then used Test Center.';
    const note = (id, detail) => log(id, detail + suffix, 'simulated');
    note(195, 'Checked the missing drive and insufficient capacity before selecting Studio USB.');
    await tick('Copy accounts and settings').uncheck();
    assert.ok(await tick('Copy all mail').isDisabled());
    await show(/280 MB needed/, lab);
    await tick('Copy accounts and settings').check();
    await show(/296 MB needed/, lab);
    note(196, 'Toggled copying accounts and settings and verified required capacity and dependent controls.');
    await tick('Copy all mail').check();
    await show(/716 MB needed/, lab);
    note(197, 'Included mail and verified the storage estimate and availability of removal.');
    await tick('Remove originals after verification').check();
    await pick('Drive password', '1');
    await pick('Confirm password', '2');
    assert.ok(await btn('Create portable copy', lab).isDisabled());
    await show(/passwords do not match/, lab);
    await pick('Confirm password', '1');
    assert.ok(await btn('Create portable copy', lab).isEnabled());
    note(200, 'Confirmed mismatched sample passwords block creation and a match allows it.');
    await tick('Simulate a verification failure').check();
    await tap('Create portable copy');
    await tap('Copy, then remove');
    await show(/Verification failed/, lab);
    assert.ok(!(await snapshot()).desktopSettings.system.portable);
    await tick('Simulate a verification failure').uncheck();
    await tap('Create portable copy');
    await tap('Copy, then remove');
    await show(/Running from Studio USB/, lab);
    assert.ok((await snapshot()).desktopSettings.system.portable.remove);
    note(
      198,
      'Verified failed copies preserve originals, then confirmed simulated removal after verification.',
    );
    await tap('Lock now');
    await pick('Current password', '2');
    await tap('Unlock');
    await show(/Choose the sample password used/, lab);
    await pick('Current password', '1');
    await tap('Unlock');
    await show(/Running from Studio USB/, lab);
    note(199, 'Created a sample password and verified incorrect and correct unlock attempts.');
    await tap('Eject safely');
    await tap('Reconnect drive');
    await pick('Current password', '1');
    await tap('Unlock');
    note(201, 'Ejected, reconnected, and unlocked an existing simulated drive.');
    await tap('Change password');
    await pick('Current password', '1');
    await pick('Drive password', '3');
    await pick('Confirm password', '3');
    await tap('Save new password');
    await open('+portable');
    await pick('Current password', '3');
    await tap('Unlock');
    await show(/Running from Studio USB/, lab);
    note(202, 'Changed the sample password and unlocked the saved drive with its new value after reload.');
  });
  await group('backup:abd', [180, 181], async () => {
    if (!desk) {
      await show('Backup & Restore is available in MailVault on desktop');
      await open('+archive');
      await lab.locator('select').first().selectOption('verify');
      await click('Archive, back up and delete', lab);
      await click('Review verified copies only', lab);
      await show(/4 unverified emails/, lab);
      await click('Remove verified copies', lab);
      await show(/2 removed · 4 left/, lab);
      log(
        180,
        'Desktop settings gated. In Test Center a verification failure retained four originals and removed only two verified copies.',
        'simulated',
      );
      return log(
        181,
        'The mobile demo has no vault-only archive-and-delete control. Verified the desktop-only notice.',
        'unavailable',
      );
    }
    const test = (id) => f.getByTestId('abd-' + id);
    if (await test('setup-backup').isDisabled()) {
      await open('backup:config');
      if (await btn('Choose Folder').count()) await click('Choose Folder');
      await open('backup:abd');
    }
    for (const [id, mode, folder] of [
      [180, 'backup', 'Clients/Skewer'],
      [181, 'archive', 'Clients/Tenderloin'],
    ]) {
      await test('setup-' + mode).click();
      await test('whole-account').waitFor();
      await test('whole-account').uncheck();
      await test('folder-' + folder).check();
      if (id === 181) await test('when-as-saved').check();
      await wait(600);
      assert.ok(await test('start').isDisabled());
      await test('confirm').check();
      await test('start').click();
      if (id === 180) {
        await test('pause').click();
        await test('resume').waitFor();
        await test('resume').click();
      }
      const job = async () => Object.values((await snapshot()).desktopSettings.system.archiveJobs)[0];
      await check(async () => (await job())?.finished, 'Archive job did not finish.', 10000);
      const result = await job();
      const state = await snapshot();
      assert.equal(result.outcome, 'completed');
      assert.ok(result.targets.length);
      for (const row of result.targets) {
        assert.equal(row.mailbox, folder);
        assert.equal(state.desktopSettings.system.archiveCopies.includes(row.id), id === 180);
        const current = state.messages.find((m) => m.id === row.id);
        assert.ok(current.vaultPresent && !current.serverPresent);
      }
      if (await test('done').isVisible()) await test('done').click();
      await open('backup:abd');
      log(
        id,
        'Archived ' +
          result.targets.length +
          ' messages in ' +
          folder +
          ', verified ' +
          (id === 180 ? 'vault and drive copies' : 'vault copies only') +
          ' and checked server removals.',
        'simulated',
      );
    }
  });
  await group('storage:danger', [123], async () => {
    // Removing the accounts reloads the app: a read during the reload throws, so read again.
    const emptied = async () => {
      let state;
      await check(
        async () => (state = await snapshot().catch(() => null))?.accountList?.length === 0,
        'Accounts remained',
        15000,
      );
      return state;
    };
    if (!desk) {
      const ids = (state) =>
        state.messages
          .filter((m) => m.serverPresent)
          .map((m) => m.id)
          .sort();
      const original = await snapshot();
      const usage = c.locator('[data-mv-local-usage]');
      const count = async () => Number(await usage.getAttribute('data-count'));
      assert.ok((await count()) > 0);
      await click('Clear offline mail');
      const sheet = f.locator('dialog.desk-sheet');
      await click('Cancel', sheet);
      assert.ok((await count()) > 0);
      await click('Clear offline mail');
      await click('Clear offline mail', sheet);
      await open('storage');
      assert.equal(await count(), 0);
      assert.equal((await snapshot()).accountList.length, original.accountList.length);
      assert.deepEqual(ids(await snapshot()), ids(original));
      await c.locator('[data-mv-download-now]').click();
      await c.locator('[data-mv-download-status=complete]').waitFor();
      assert.ok((await count()) > 0);
      await click('Remove all accounts');
      await by('button', 'Cancel', f).last().click();
      assert.equal((await snapshot()).accountList.length, original.accountList.length);
      await click('Remove all accounts');
      await by('button', 'Remove all accounts', f).last().click();
      const final = await emptied();
      assert.deepEqual(ids(final), ids(original));
      return log(
        123,
        'Canceled both destructive actions. Cleared local mail, checked the accounts survived reload and restored offline copies. Removed all accounts and verified identical sample server message IDs.',
        'simulated',
      );
    }
    await click('Empty the vault');
    await by('button', 'Empty the vault', f).last().click();
    await emptied();
    log(
      123,
      'Confirmed empty vault in the disposable test profile and verified no accounts remained.',
      'simulated',
    );
  });
  await page.close();
}
