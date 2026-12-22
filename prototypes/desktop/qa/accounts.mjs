// Settings S83–109 and S132–159. Every case has a fresh browser context.
// Drive rendered controls and inspect both the visible result and the local
// adapter. No fixture changes through evaluate or requests to mail providers.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { monitorWorkspace } from './workspace-load.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = new URL(process.env.URL || 'http://127.0.0.1:5197/App/');
assert(['localhost', '127.0.0.1'].includes(url.hostname));
const devices = (process.env.DEVICES || 'desktop,iphone,ipad,fold-open,fold-closed').split(',');
const only = process.env.ONLY?.split(',').map(Number);
const out = process.env.OUTPUT || join(tmpdir(), 'df98-accounts.json');
const results =
  (process.env.DEVICES || process.env.ONLY) && fs.existsSync(out)
    ? JSON.parse(fs.readFileSync(out, 'utf8'))
    : [];
const browser = await chromium.launch();
const ac = (section) => 'accounts&section=' + section;
const message = (e) =>
  String(e?.message || e)
    .replace(/\x1b\[\d+m/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 820);
const cases = [];
function test(ids, route, steps) {
  if (!process.env.ONLY || ids.some((i) => only.includes(i))) cases.push({ ids, route, steps });
}
async function run(device, { ids, route, steps }) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 940 },
    locale: 'en-US',
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(15000);
  const errors = [];
  const assetFailures = monitorWorkspace(page, errors);
  page.on('pageerror', (e) => errors.push(message(e)));
  page.on('dialog', async (d) => {
    errors.push(d.message());
    await d.dismiss();
  });
  const f = page.frameLocator('iframe[title="MailVault"]'),
    body = f.locator('body'),
    win = f.locator('.settings-window'),
    c = win.getByTestId('settings-content');
  const wait = (t) => page.waitForTimeout(t);
  const ready = async () => {
    await c.waitFor({ timeout: 26000 });
    await wait(300);
  };
  const btn = (name, root = c) => root.getByRole('button', { name, exact: typeof name === 'string' }).first();
  const click = async (name, root) => {
    await btn(name, root).click();
    await wait(115);
  };
  const txt = (name, root = c) => root.getByText(name, { exact: typeof name === 'string' }).first();
  const tid = (key, root = c) => root.getByTestId(key);

  const input = (name, root = c) =>
    root
      .locator('input,textarea')
      .and(root.getByLabel(name, { exact: true }))
      .first();
  const blur = async () => {
    await body.evaluate(() => document.activeElement?.blur());
    await wait(320);
  };
  const pick = async (name, value, root = c) => {
    await click(name, root);
    const options = body.getByRole('option');
    if (!(await options.count())) throw new Error('No options for ' + name);
    await options.filter({ hasText: value }).first().click();
    await wait(140);
  };
  const flush = async () => {
    await wait(490);
    await body.evaluate(() => window.__MAILVAULT_DEMO__.flush());
  };
  const reload = async () => {
    await flush();
    await page.reload();
    await ready();
  };
  const read = async () =>
    body.evaluate(
      async () =>
        JSON.parse(await window.__MAILVAULT_DEMO__.backend.invoke('read_settings_json'))['mailvault-settings']
          .state,
    );
  const invoke = (method, params = {}) =>
    body.evaluate(
      (_, [method, params]) => window.__MAILVAULT_DEMO__.backend.invoke(method, params),
      [method, params],
    );
  const scene = async (query) => {
    await flush();
    await page.goto(new URL('mobile.html?device=' + device + '&' + query, url).href);
    await body.waitFor({ timeout: 26000 });
  };
  const accounts = async () => (await invoke('accounts.list')).accounts;
  const rpc = (method, params) => invoke('daemon_rpc', { method, params });
  const done = new Map();
  const record = (n, detail, status = 'passed') => {
    assert(ids.includes(n));
    done.set(n, { device, id: 'S' + n, status, detail });
  };
  const mock = (n, d) => record(n, d, 'simulated');
  const gate = (n, d) => record(n, d, 'unavailable');
  const until = async (predicate, msg) => {
    for (let i = 0; i < 36; i++) {
      if (await predicate()) return;
      await wait(105);
    }
    throw Error(msg);
  };
  let error;
  try {
    await page.goto(new URL('mobile.html?device=' + device + '&settings=' + route, url).href);
    await ready();
    const phone = await body.evaluate(() => window.__MV_PHONE__);
    const id = (await accounts())[0]?.id;
    await steps({
      page,
      device,
      phone,
      f,
      body,
      win,
      c,
      id,
      wait,
      btn,
      click,
      txt,
      tid,
      input,
      pick,
      blur,
      flush,
      reload,
      scene,
      ready,
      read,
      invoke,
      accounts,
      rpc,
      record,
      mock,
      gate,
      until,
    });
    if (errors.length) throw Error(errors.join(' '));
  } catch (e) {
    error = [...assetFailures.slice(0, 3), ...errors.slice(0, 2), message(e)].join(' ');
    console.error(
      device,
      ids.join(','),
      error,
      e.stack
        ?.split('\n')
        .filter((l) => l.includes('accounts.mjs'))
        .slice(-3),
      errors,
    );
    console.error((await body.innerText({ timeout: 800 }).catch(() => '')).slice(-470));
  }
  for (const n of ids) {
    const row = done.get(n);
    if (!row || errors.length) record(n, error || 'Missing assertion', 'failed');
    const entry = done.get(n);
    const i = results.findIndex((r) => r.id === entry.id && r.device === device);
    if (i >= 0) results.splice(i, 1);
    results.push(entry);
  }
  console.log(
    device,
    route,
    ids[0],
    Array.from(done.values())
      .map((r) => r.status[0])
      .join(''),
  );
  fs.writeFileSync(out, JSON.stringify(results, null, 2));
  await page.close();
}

test(
  [83, 84, 85, 86],
  ac('profile'),
  async ({ c, id, click, txt, input, read, reload, wait, record, blur }) => {
    await input('Display Name').fill('Studio review');
    await blur();
    await click(/^Personal 3$/);
    await txt('Yes').click();
    const editor = c.locator('[contenteditable=true]').first();
    await editor.fill('Review team');
    await wait(600);
    await blur();
    await txt('No').click();
    await reload();
    const s = await read();
    assert.equal(s.displayNames[id], 'Studio review');
    assert.equal(await input('Display Name').inputValue(), 'Studio review');
    record(83, 'Changed the display name and verified the profile after reload.');
    assert.equal(s.accountGroups[id], 'Personal');
    record(84, 'Moved Prime Cut Studio to Personal and verified the saved account group.');
    assert.match(s.signatures[id].text, /Review team/);
    record(85, 'Typed a signature and verified its saved text after reload.');
    assert.equal(s.signatures[id].enabled, false);
    await txt('Yes').click();
    await wait(450);
    assert.equal((await read()).signatures[id].enabled, true);
    assert.match(await editor.innerText(), /Review team/);
    record(86, 'Disabled the signature, reloaded and re-enabled it without losing its contents.');
  },
);
test([87, 88, 89, 90], ac('groups'), async ({ c, txt, input, click, reload, record, read, btn, blur }) => {
  const personal = c.locator('.groups-row').first();
  await personal.locator('.groups-member').filter({ hasText: 'Studio Accounts' }).click();
  await click('Change icon: Personal');
  await txt('🎨').click();
  await input('Hex color: Personal').fill('#1a6c58');
  await input('Hex color: Personal').press('Enter');
  await blur();
  await click('New group');
  await input('Group name').fill('Suppliers');
  await input('Group name').press('Enter');
  await reload();
  const s = await read();
  assert.equal(
    await personal
      .locator('.groups-member')
      .filter({ hasText: 'Studio Accounts' })
      .getAttribute('aria-pressed'),
    'true',
  );
  record(87, 'Assigned Studio Accounts to Personal and verified its membership on reload.');
  await input('Group name: Suppliers').waitFor();
  record(88, 'Created Suppliers and found the new group after reload.');
  assert.equal(await btn('Change icon: Personal').innerText(), '🎨');
  record(89, 'Picked a palette icon and verified the group retained it.');
  assert.equal(s.accountGroupColors.personal.toLowerCase(), '#1a6c58');
  record(90, 'Changed the group hex color and verified it after reload.');
});
test(
  [91, 92, 93, 94],
  ac('aliases'),
  async ({ tid, click, c, id, reload, read, record, blur, body, mock }) => {
    await tid('aliases-refresh-btn').click();
    await tid('alias-suggestion-add').first().click();
    await c.getByLabel('Remove bookings@primecut.studio').waitFor();
    await tid('alias-add-input').fill('qa@primecut.studio');
    await tid('alias-add-name-input').fill('QA desk');
    await blur();
    await tid('alias-add-btn').click();
    await c.getByLabel('Remove qa@primecut.studio').waitFor();
    await c.getByLabel('Send from qa@primecut.studio by default').check();
    const name = tid('alias-name-input').last();
    await name.fill('Review desk');
    await name.blur();
    await reload();
    const state = await read(),
      aliases = state.aliases[id];
    assert(aliases.some((a) => a.address === 'bookings@primecut.studio'));
    record(91, 'Refreshed aliases, accepted a detected address and verified it was retained.');
    const alias = aliases.find((a) => a.address === 'qa@primecut.studio');
    assert(alias);
    record(92, 'Added a manual address and verified the reloaded alias list.');
    assert.equal(state.sendAsAddresses[id], alias.address);
    record(93, 'Made the new address the default sender and checked the selected identity.');
    assert.equal(alias.name, 'Review desk');
    const verify = async (address, status) => {
      await c.getByLabel('Verify ' + address).click();
      await tid('send-as-verify-send', body).click();
      const result = tid('send-as-verify-result', body);
      await result.waitFor();
      assert.match(await result.innerText(), status);
      await click('Close', tid('send-as-verify-modal', body));
    };
    await verify('qa@primecut.studio', /accepted/);
    const sent = await body.evaluate(() =>
      window.__MAILVAULT_DEMO__.backend
        .snapshot()
        .messages.find((m) => m.subject === 'MailVault send-as test'),
    );
    assert.equal(sent.from.address, alias.address);
    assert.equal(sent.from.name, alias.name);
    await tid('alias-add-input').fill('rejected@primecut.studio');
    await blur();
    await tid('alias-add-btn').click();
    await verify('rejected@primecut.studio', /refused/);
    mock(
      94,
      'Changed the alias name, checked the accepted test message in Sent and verified a denied sample alias.',
    );
  },
);
test([95, 99], ac('connection'), async ({ click, pick, accounts, id, record, mock, reload, until }) => {
  await click('Update');
  await pick(/New Password|Choose sample password/, 'New demo password');
  await click('Save Password');
  await until(
    async () => (await accounts()).find((a) => a.id === id).demoPasswordRevision === 1,
    'Password revision unchanged',
  );
  await pick(/Auto-detect, currently/, 'Archive');
  await click('Save Sent folder');
  await reload();
  const a = (await accounts()).find((a) => a.id === id);
  assert.equal(a.demoPasswordRevision, 1);
  mock(
    95,
    'Selected a sample credential and confirmed its revision increased on reload. No real secret was saved.',
  );
  assert.equal(a.sentFolderOverride, 'Archive');
  await click(/Auto-detect or create/);
  await until(
    async () => (await accounts()).find((a) => a.id === id).sentFolderOverride === 'Sent',
    'Sent auto-detect failed',
  );
  record(99, 'Overrode Sent with Archive, reloaded and restored the detected Sent folder.');
});
for (const [n, provider, section, choice, key, expected] of [
  [96, 'Google', 'google-client', 'MailVault', 'oauth2ClientId', 'demo-mailvault'],
  [97, 'Microsoft', 'ms-transport', 'Graph', 'oauth2Transport', 'graph'],
]) {
  test([n], ac('connection'), async ({ tid, pick, mock, reload, until, accounts }) => {
    await pick(/Sample connection|Prime Cut Studio · Password/, provider);
    const panel = tid(section + '-section');
    await panel.waitFor();
    await pick(/sign-in app|Connect over|Thunderbird|IMAP/i, choice, panel);
    await panel.locator('button').last().click();
    await until(
      async () => (await accounts()).some((a) => a[key] === expected),
      'No persisted ' + provider + ' change',
    );
    await reload();
    await pick(/Sample connection|Prime Cut Studio · Password/, provider);
    await until(
      async () => (await tid(section + '-current').innerText()).includes(choice),
      'Provider selection not retained',
    );
    mock(
      n,
      'Selected ' +
        provider +
        ', switched to ' +
        choice +
        ' and checked the reloaded account. No provider contacted.',
    );
  });
}
test([98], ac('connection'), async ({ body, input, pick, click, accounts, id, until, mock, blur }) => {
  await click('Change server');
  await input('IMAP host', body).fill('imap.review.example');
  await input('SMTP host', body).fill('smtp.review.example');
  await blur();
  await pick(/Choose sample password/, 'New demo password', body);
  await click('Verify & Save', body);
  await until(
    async () => (await accounts()).find((a) => a.id === id).smtpHost === 'smtp.review.example',
    'Server change was not saved',
  );
  assert.equal((await accounts()).find((a) => a.id === id).imapHost, 'imap.review.example');
  mock(98, 'Changed IMAP and SMTP hosts, used sample verification and checked both saved hosts.');
});

test(
  [100, 101, 102, 103],
  ac('advanced'),
  async ({ c, id, tid, click, txt, body, reload, record, read, wait, mock, until, blur, page }) => {
    const picture = tid('account-picture');
    await until(
      async () => !!(await picture.locator('img,[style*="data:image"]').count()),
      'Sample Gravatar never loaded',
    );
    await tid('account-gravatar').click();
    await until(
      async () => !(await picture.locator('img,[style*="data:image"]').count()),
      'Gravatar still visible',
    );
    mock(101, 'Disabled the offline Gravatar sample and checked that the profile picture disappeared.');
    const data = await body.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 48;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffae44';
      ctx.fillRect(0, 0, 48, 48);
      return canvas.toDataURL().split(',')[1];
    });
    await tid('account-picture-input').setInputFiles({
      name: 'portrait.png',
      mimeType: 'image/png',
      buffer: Buffer.from(data, 'base64'),
    });
    await until(async () => !!(await read()).accountImages[id], 'Local portrait missing');
    await reload();
    assert.match((await read()).accountImages[id], /^data:image/);
    await click(/Remove/, picture);
    await until(async () => !(await read()).accountImages[id], 'Image removal failed');
    record(100, 'Uploaded a local PNG, confirmed it survived reload and removed it.');
    await click(/Avatar Color/);
    const hex = body.getByRole('textbox', { name: /Avatar Color/ });
    await hex.fill('#246655');
    await hex.press('Enter');
    await blur();
    if (await hex.isVisible()) await page.keyboard.press('Escape');
    await until(
      async () => (await read()).accountColors[id]?.toLowerCase() === '#246655',
      'Color value not applied',
    );
    await txt('Account Hidden').click();
    await reload();
    const s = await read();
    assert.equal(s.accountColors[id].toLowerCase(), '#246655');
    record(102, 'Set an exact avatar color through the color picker and verified the saved value.');
    assert.equal(s.hiddenAccounts[id], true);
    await c.getByRole('radio', { name: 'Account Visible' }).click();
    await until(async () => !(await read()).hiddenAccounts[id], 'Account still hidden');
    record(103, 'Hid the account, checked persistence and restored visibility.');
  },
);
test([104], ac('advanced'), async ({ click, reload, accounts, id, until, record }) => {
  const size = (await accounts()).length;
  await click('Remove This Account');
  await click('Cancel');
  assert.equal((await accounts()).length, size);
  await click('Remove This Account');
  await click('Remove');
  await until(
    async () => !(await accounts()).some((a) => a.id === id),
    'Account remained after confirmation',
  );
  await reload();
  assert.equal((await accounts()).length, size - 1);
  record(
    104,
    'Canceled removal, then confirmed it and verified that the account list stayed one smaller after reload.',
  );
});
test(
  [105],
  ac('devices'),
  async ({ click, btn, body, phone, mock, txt, accounts, scene, ready, until, id, win, read }) => {
    if (phone) {
      assert.equal(await btn(/Show QR code/).count(), 0);
      await btn('Export…').waitFor();
      const search = win.locator('.settings-sidebar .settings-search input');
      // Back on a page a link opened leaves Settings: open the list as its button does.
      if (!(await search.isVisible())) await scene('settings=index');
      await search.fill('scan QR');
      await click(/Import from computer/, win);
      const sheet = body.locator('dialog.desk-sheet');
      const password = sheet.locator('#mv-import-password');
      const scan = async (mode = 'ready') => {
        await sheet.getByLabel('Sample camera').selectOption(mode);
        await click('Scan code', sheet);
      };
      const unlock = async () => {
        await password.fill('demo-transfer');
        await click('Import accounts', sheet);
        await txt('Import finished', sheet).waitFor();
      };
      const before = await accounts();
      const original = await read();
      await click('Import from computer');
      await scan('failed');
      await txt(/camera could not start/, sheet).waitFor();
      await click('Scan again', sheet);
      await until(() => txt(/Part [12] of 3/, sheet).isVisible(), 'Multipart scan progress missing');
      await click('Cancel', sheet);
      await scan('denied');
      await txt(/cannot use the camera/, sheet).waitFor();
      await click('Allow sample camera', sheet);
      await password.waitFor();
      await click('Back', sheet);
      await scan('expired');
      await password.fill('demo-transfer');
      await click('Import accounts', sheet);
      await txt(/could not be read in full/, sheet).waitFor();
      await click('Scan again', sheet);
      await password.fill('short');
      assert(await btn('Import accounts', sheet).isDisabled());
      await password.fill('incorrect-password');
      await click('Show', sheet);
      assert.equal(await password.getAttribute('type'), 'text');
      await click('Hide', sheet);
      assert.equal(await password.getAttribute('type'), 'password');
      await click('Import accounts', sheet);
      await txt(/does not open this code/, sheet).waitFor();
      assert.equal(await password.inputValue(), '');
      assert.deepEqual(await accounts(), before);
      await unlock();
      assert.equal(await sheet.locator('[aria-labelledby=mv-import-existing] li').count(), 2);
      assert.equal(await sheet.locator('[aria-labelledby=mv-import-skipped] li').count(), 1);
      await click('Done', sheet);
      assert.deepEqual(await accounts(), before);
      assert.equal((await read()).listDensity, original.listDensity);
      assert.deepEqual((await read()).demoOfflineWindows, original.demoOfflineWindows);
      await scene('settings=accounts&section=advanced');
      await ready();
      await click('Remove This Account');
      await click('Remove');
      await until(async () => !(await accounts()).some((a) => a.id === id), 'Removal did not finish');
      await scene('action=add');
      await click('Import from computer', body.locator('.account-setup-window'));
      await scan('mixed');
      await until(
        () => txt(/not a MailVault set-up code/, sheet).isVisible(),
        'Unrelated QR code not identified',
      );
      await unlock();
      assert.equal(await sheet.locator('[aria-labelledby=mv-import-added] li').innerText(), before[0].email);
      assert.equal(
        await sheet.locator('[aria-labelledby=mv-import-existing] li').innerText(),
        before[1].email,
      );
      await click('Done', sheet);
      await sheet.waitFor({ state: 'hidden' });
      await scene('settings=accounts&section=devices');
      await ready();
      const after = await accounts();
      assert.equal(after.length, before.length);
      assert(after.some((a) => a.id === id));
      await scene('settings=accounts&section=devices&label=mobile.import.entry&profile=free');
      await ready();
      assert.equal((await accounts()).length, 1);
      const prior = await read();
      assert.notEqual(prior.listDensity, 'compact');
      await click('Import from computer');
      await txt(/Only “Setup code with settings”/, sheet).waitFor();
      await scan('settings');
      await unlock();
      await txt(/Applied Compact list spacing and six months/, sheet).waitFor();
      assert.equal(await sheet.locator('[aria-labelledby=mv-import-added] li').count(), 1);
      assert.equal(await sheet.locator('[aria-labelledby=mv-import-existing] li').count(), 1);
      await click('Done', sheet);
      await scene('settings=accounts&section=devices&profile=free');
      await ready();
      const importedAccounts = await accounts();
      assert.equal(importedAccounts.length, 2);
      const applied = await read();
      assert.equal(applied.listDensity, 'compact');
      assert.deepEqual(applied.demoOfflineWindows, {
        ...prior.demoOfflineWindows,
        ...Object.fromEntries(importedAccounts.map((a) => [a.id, '6m'])),
      });
      assert.deepEqual(applied.notificationSettings, prior.notificationSettings);
      await scene('profile=empty');
      await click('Import from computer', body.getByTestId('welcome-screen'));
      await scan();
      await password.waitFor();
      await click('Close', sheet);
      assert.equal((await accounts()).length, 0);
      await scene('onboarding=1&profile=empty');
      await body.getByTestId('onboarding-continue').click();
      await body.getByTestId('onboarding-storage').getByTestId('onboarding-continue').click();
      await click('Import from computer', body.getByTestId('onboarding-account'));
      await scan();
      await click('Use sample password', sheet);
      assert.equal(await password.inputValue(), 'demo-transfer');
      await click('Import accounts', sheet);
      await txt('Import finished', sheet).waitFor();
      assert.equal(await sheet.locator('[aria-labelledby=mv-import-added] li').count(), 2);
      await click('Done', sheet);
      await body.getByTestId('onboarding-account').waitFor({ state: 'hidden' });
      assert.equal((await accounts()).length, 2);
      mock(
        105,
        'QR search found the receiver only. Tested cancellation, camera recovery, expiry, wrong password, duplicates, account recovery and onboarding. The optional settings code persisted Compact spacing and six months offline for both accounts without changing notifications.',
      );
      return;
    }
    assert.equal(await btn('Import from computer').count(), 0);
    await click(/Show QR code/);
    const lab = body.locator('.lab-stack');
    await click('Create transfer code', lab);
    await click('Expire code', lab);
    await txt(/code expired/, lab).waitFor();
    await click('Create another code', lab);
    await click('Simulate QR scan', lab);
    const code = (await lab.innerText()).match(/\b\d{6}\b/)[0],
      entry = lab.getByRole('textbox');
    await entry.fill('999999');
    assert(await btn('Confirm transfer', lab).isDisabled());
    await entry.fill(code);
    await click('Confirm transfer', lab);
    await txt(/Transfer accepted/, lab).waitFor();
    mock(105, 'Expired and renewed a setup code, rejected a mismatch and confirmed the matching scan.');
  },
);
test(
  [106],
  ac('devices'),
  async ({ click, body, phone, mock, blur, btn, until, scene, ready, accounts, id }) => {
    await click('Export…');
    const modal = body.locator('.account-transfer-window');
    const confirm = modal.locator('#transfer-export-confirm');
    await modal.locator('fieldset input[type=checkbox]').last().press('Space');
    await modal.locator('#transfer-export-password').fill('demo-transfer');
    await confirm.fill('mismatch');
    assert(await btn('Export accounts', modal).isDisabled());
    await confirm.fill('demo-transfer');
    await blur();
    await click('Export accounts', modal);
    const manifest = await body.evaluate(() => JSON.parse(sessionStorage.getItem('mv-review-transfer')));
    assert.equal(manifest.ids.length, 4);
    assert(!JSON.stringify(manifest).includes('demo-transfer'));
    if (!phone) {
      await click('Close', modal);
      await scene('settings=accounts&section=advanced');
      await ready();
      await click('Remove This Account');
      await click('Remove');
      await until(
        async () => !(await accounts()).some((a) => a.id === id),
        'Temporary removal did not finish',
      );
      await scene('settings=accounts&section=devices');
      await ready();
      await click('Import…');
      await click(/Choose file/, modal);
      const password = modal.locator('#transfer-import-password');
      await password.fill('demo-transfer');
      await click('Unlock', modal);
      await until(
        async () => (await modal.locator('fieldset input:disabled').count()) === 3,
        'Imported accounts not identified as duplicates',
      );
      await click('Import', modal);
      await modal.waitFor({ state: 'hidden' });
      await ready();
      assert((await accounts()).some((a) => a.id === id));
    }
    mock(
      106,
      'Excluded one account, checked mismatching passwords and exported four sample records in this tab.' +
        (phone
          ? ' The phone shares export only.'
          : ' Reimported a removed account and checked that three existing accounts were skipped.'),
    );
  },
);
test([107, 108, 109], 'views', async ({ tid, click, record, reload, rpc, blur, txt, until }) => {
  await tid('views-row-demo-invoices').click();
  await tid('view-name').fill('Studio invoices');
  await blur();
  await click('Save');
  await until(
    async () => (await rpc('views.list')).some((v) => v.name === 'Studio invoices'),
    'Rename did not persist',
  );
  await tid('views-new').click();
  await tid('view-name').fill('Review search');
  await tid('view-query').fill('invoice');
  await blur();
  await tid('view-show-timeline').click();
  await click('Save');
  await reload();
  const views = await rpc('views.list');
  assert(views.some((v) => v.name === 'Studio invoices'));
  record(107, 'Renamed Invoices and verified the updated view after reload.');
  const row = views.find((v) => v.name === 'Review search');
  assert(row);
  assert.match(JSON.stringify(row.def), /invoice/);
  record(108, 'Created a view filtered by invoice and checked its reloaded definition.');
  assert.equal(row.def.showTimeline, true);
  await txt('Review search').click();
  assert(await tid('view-show-timeline').locator('input').isChecked());
  record(109, 'Enabled the timeline, saved and reopened the view to verify the switch.');
});
test([132, 134], 'billing', async ({ body, click, tid, record, mock, read, reload, until }) => {
  const toggle = tid('billing-lifecycle-toggle').locator('input');
  const before = await toggle.isChecked();
  await toggle.press('Space');
  await reload();
  assert.equal(await toggle.isChecked(), !before);
  assert.equal((await read()).lifecycleMessages, !before);
  record(134, 'Changed the Premium inbox notice preference and verified the state on reload.');
  await click('Manage Subscription');
  await click('No', body);
  const lab = body.locator('.lab-stack');
  await click(/Restore/i, lab);
  await click('Active subscription', lab);
  await until(
    async () => /restored|active again/i.test(await lab.innerText()),
    'No restored subscription notice',
  );
  mock(
    132,
    'Opened subscription management, restored an active sample subscription and verified the result.',
  );
});
test([133], 'billing&profile=limit', async ({ click, txt, until, mock, body, reload }) => {
  await txt('Studio iPhone').waitFor();
  await click('Remove device');
  await until(async () => !(await txt('Studio iPhone').count()), 'Device remains on plan');
  const profile = await body.evaluate(() => window.__MV_BILLING__);
  assert.equal(profile.activeClientCount, 2);
  assert(profile.activeClients.some((a) => a.clientName === 'Studio Mac'));
  await reload();
  assert.equal(await txt('Studio iPhone').count(), 0);
  mock(
    133,
    'Released the iPhone from the full sample plan and verified the remaining two seats included this Mac.',
  );
});
test([135], 'help', async ({ win, phone, read, until, record, scene }) => {
  const toggle = win.getByRole('switch', { name: 'Show advanced settings' }).first();
  // Back on a page a link opened leaves Settings: open the list as its button does.
  if (phone && !(await toggle.count())) await scene('settings=index');
  await toggle.waitFor({ state: 'attached' });
  const visiblePages = () => win.locator('.settings-nav-item:visible').count();
  const pages = await visiblePages();
  const was = await toggle.isChecked();
  await toggle.press('Space');
  await until(async () => (await read()).settingsAdvanced === !was, 'Advanced flag unchanged');
  await until(
    async () => (was ? (await visiblePages()) < pages : (await visiblePages()) > pages),
    'Changing tiers did not change the page count',
  );
  await toggle.press('Space');
  await until(async () => (await read()).settingsAdvanced === was, 'Could not restore tier');
  await until(async () => (await visiblePages()) === pages, 'The original pages did not return');
  record(
    135,
    'Changed the settings tier and restored it, verifying the page count and saved preference in both directions.',
  );
});
test([136, 137], 'help', async ({ phone, tid, txt, record, body, btn, click, read, reload, scene, page }) => {
  if (phone) {
    const sheet = body.locator('dialog.desk-sheet');
    const tip = body.getByTestId('mobile-daily-tip');
    const progress = tid('mobile-lesson-progress');
    await progress.waitFor();
    assert.equal(await progress.innerText(), '0 of 3 complete');
    assert.equal(await tip.count(), 0);
    await tid('lesson-row').first().click();
    assert(await btn('Save preview', sheet).isDisabled());
    await click('One line', sheet);
    assert.equal(await sheet.locator('.mobile-sample span').count(), 2);
    await click('Save preview', sheet);
    await txt('1 of 3 complete', sheet).waitFor();
    await click('Next lesson', sheet);
    await click('Star or unstar', sheet);
    await click('Save swipe', sheet);
    await txt('2 of 3 complete', sheet).waitFor();
    await click('Next lesson', sheet);
    const rows = sheet.getByRole('checkbox');
    await rows.first().check();
    assert(await btn('Archive selected samples', sheet).isDisabled());
    await rows.last().check();
    await click('Archive selected samples', sheet);
    assert.equal(await sheet.locator('.desk-row').innerText(), 'Nell · Print deadline');
    await txt('3 of 3 complete', sheet).waitFor();
    await click('Done', sheet);
    await reload();
    assert.equal(await progress.innerText(), '3 of 3 complete');
    const learned = await read();
    assert.equal(learned.listPreviewLines, 1);
    assert.equal(learned.swipeLeftAction, 'star');
    assert.equal(learned.trackpadSwipeEnabled, true);
    assert.equal(learned.mobileLearning.enabled, false);
    await tid('lessons-restart').click();
    await click('Cancel');
    assert.equal(await progress.innerText(), '3 of 3 complete');
    await tid('lessons-restart').click();
    await tid('lessons-restart-yes').click();
    await tid('lessons-restart-done').waitFor();
    await reload();
    assert.equal(await progress.innerText(), '0 of 3 complete');
    const reset = await read();
    assert.equal(reset.listPreviewLines, 1);
    assert.equal(reset.swipeLeftAction, 'star');
    assert.equal(reset.mobileLearning.enabled, true);
    await scene('thread=none');
    await click('Choose your inbox preview', tip);
    await click('Close', sheet);
    await click('Hide tip for today', tip);
    await tip.waitFor({ state: 'detached' });
    await scene('thread=none');
    await body.getByTestId('mailbox-title').waitFor();
    assert.equal(await tip.count(), 0);
    await page.clock.setFixedTime(new Date(Date.now() + 86400000));
    await scene('thread=none');
    await tip.waitFor();
    record(
      137,
      'Canceled then confirmed restart. Progress reset without losing the saved preview or swipe. Opened the first inbox tip, hid it for the day and verified it returned the next day.',
    );
    await scene('onboarding=1&profile=empty');
    await click('Lessons', body.getByTestId('onboarding-splash'));
    await sheet.getByTestId('lesson-row').first().click();
    await click('No preview', sheet);
    await click('Save preview', sheet);
    await click('Back', sheet);
    await txt('1 of 3 complete', sheet).waitFor();
    await click('Close', sheet);
    assert.equal((await read()).listPreviewLines, 0);
    record(
      136,
      'Completed all three mobile lessons through Help, changed two real preferences and archived just two sample messages. Checked saved progress after reload and tried a lesson from onboarding.',
    );
    return;
  }
  await tid('lessons-restart').click();
  await tid('lessons-restart-yes').click();
  await tid('lessons-restart-done').waitFor();
  record(137, 'Confirmed restarting the daily lesson sequence and verified the completed restart.');
  await tid('lesson-row').first().click();
  await txt('Got it', body).waitFor();
  await click('Got it', body);
  await txt('Got it', body).waitFor({ state: 'hidden' });
  record(136, 'Delivered the first lesson into the inbox, opened it and dismissed the tip.');
});
test(
  [138, 139],
  'templates',
  async ({ click, input, read, record, reload, blur, txt, body, tid, scene, until }) => {
    await click('Add Template');
    await input('Template name').fill('Receipt follow-up');
    await input('Template body').fill('Thanks, ');
    await blur();
    await click('{name}');
    await blur();
    await click('Save');
    await reload();
    const entry = (await read()).emailTemplates.find((t) => t.name === 'Receipt follow-up');
    assert(entry);
    await txt('Receipt follow-up').waitFor();
    record(138, 'Created a named template and verified it after reload.');
    assert.match(entry.body, /Thanks,.*\{name\}/);
    await click('Add Template');
    await input('Template name').fill('Not saved');
    await blur();
    await click('Cancel');
    assert(!(await read()).emailTemplates.some((t) => t.name === 'Not saved'));
    await scene('action=compose');
    await tid('compose-templates-btn', body).waitFor();
    await blur();
    await tid('compose-templates-btn', body).click();
    await tid('compose-template-item', body).filter({ hasText: 'Receipt follow-up' }).click();
    await until(
      async () => /Thanks,.*\{name\}/.test(await tid('compose-body', body).innerText()),
      'The saved template did not insert into a new draft.',
    );
    record(
      139,
      'Inserted a placeholder, canceled a second template and applied the saved body in a new draft.',
    );
  },
);
test([140], 'language', async ({ tid, c, blur, mock, click }) => {
  await tid('tr-wrong').fill('Current demo phrase');
  await tid('tr-fix').fill('Corrected demo phrase');
  await tid('tr-where').fill('Inbox header');
  await blur();
  await tid('tr-submit').click();
  const preview = c.getByRole('status');
  await preview.waitFor();
  for (const phrase of ['Current demo phrase', 'Corrected demo phrase', 'Inbox header'])
    assert((await preview.innerText()).includes(phrase));
  await click('Close preview');
  assert.equal(await tid('tr-wrong').inputValue(), '');
  mock(
    140,
    'Filled a translation report and verified both phrases and location in the unsent local preview.',
  );
});

test(
  [141, 142, 143, 144, 145, 146],
  'ai-providers',
  async ({ c, tid, body, read, click, txt, pick, input, record, mock, blur, reload, until }) => {
    await tid('ai-settings-enable').click();
    await pick(/AI provider|Local model|Apple Intelligence/, 'Custom endpoint');
    await input('Endpoint URL').fill('https://review.example/v1');
    await input('Model').fill('sample-instruct');
    await blur();
    await pick(/API key/, 'Demo key');
    await click('Save');
    await until(async () => /saved/i.test(await c.innerText()), 'No saved key feedback');

    await click('Check status');
    await click('Send test message');
    await tid('ai-preview-confirm', body).click();
    await txt(/Local simulation received/, c).waitFor();
    await tid('ai-settings-skip-preview').click();
    await reload();
    const s = (await read()).aiSettings;
    assert(await body.evaluate(() => window.__MAILVAULT_DEMO__.backend.invoke('ai.has_demo_key')));
    await click('Remove');
    assert.equal(
      await body.evaluate(() => window.__MAILVAULT_DEMO__.backend.invoke('ai.has_demo_key')),
      false,
    );
    mock(
      145,
      'Selected and saved the demo API key, confirmed retention after reload, then removed it. No external credentials used.',
    );
    assert.equal(s.enabled, true);
    record(141, 'Enabled AI and verified the expanded provider settings were retained.');
    assert.equal(s.provider, 'endpoint');
    assert.equal(s.endpointConsented, true);
    mock(142, 'Switched to a custom provider and reviewed and confirmed its sample request.');
    assert.equal(s.endpointUrl, 'https://review.example/v1');
    record(143, 'Entered a sample endpoint URL, tested it and verified it after reload.');
    assert.equal(s.endpointModel, 'sample-instruct');
    record(144, 'Changed the model and verified its saved name.');
    assert.equal(s.skipPreview, true);
    await click('Send test message');
    await txt(/Local simulation received/).waitFor();
    assert.equal(await tid('ai-preview-confirm', body).count(), 0);
    await input('Endpoint URL').fill('https://offline.example');
    await blur();
    await click('Send test message');
    await tid('ai-preview-confirm', body).click();
    await txt(/Sample provider offline/).waitFor();
    mock(
      146,
      'Enabled Skip review, confirmed a test ran directly and verified a different endpoint required a new review, then returned an offline error.',
    );
  },
);
test([147, 148], 'unsubscribe', async ({ body, tid, mock, reload, rpc, until, txt }) => {
  const sub = tid('unsubscribe-sender');
  const n = await sub.count();
  await sub.first().click();
  await body.getByRole('button', { name: 'Unsubscribe', exact: true }).last().click();
  await until(async () => (await sub.count()) === n - 1, 'No sender removed');
  await reload();
  assert.equal(await sub.count(), n - 1);
  mock(
    147,
    'Confirmed a sample unsubscribe and verified the sender stayed off the active list after reload.',
  );
  const history = await rpc('unsubscribe.history', {});
  assert(history.some((s) => JSON.stringify(s).includes('release@meatpad.app')));
  await txt('release@meatpad.app').waitFor();
  mock(148, 'Verified that the removed sender was recorded in the Unsubscribed table and in local history.');
});
test(
  [149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159],
  'auto-tags',
  async ({ c, body, tid, click, txt, input, blur, record, mock, reload, rpc, until, wait, scene, ready }) => {
    await click('New rule');
    await input('Name').fill('Filtered proofs');
    await input('Rule, in plain English').fill('Find campaign proof artwork');
    await input('New tag name').fill('Review pending');
    await blur();
    await click('Create tag');
    await txt('Hide from Inbox').click();
    await txt('Narrow it down (optional)').click();
    const segment = async (name, value) => {
      const group = c.getByRole('radiogroup', { name, exact: true });
      const radio = group.getByRole('radio', { name: value, exact: true });
      await radio.press('Space');
      assert(await radio.isChecked());
    };
    await segment('Has attachment', 'Yes');
    await segment('Mailing-list header present', 'No');
    const field = async (name, value) => {
      const field = input(name);
      await field.fill(value);
      await wait(250);
      await field.press('Tab');
      await blur();
      assert.equal(await field.inputValue(), value);
    };
    await field('From address', 'ana@sizzlemedia.co');
    await field('From domain', 'sizzlemedia.co');
    await txt('Advanced options').click();
    const slider = c.locator('input[type=range]');
    await slider.press('ArrowRight');
    await slider.press('ArrowRight');
    await click('Preview');
    await tid('auto-tag-preview-results').waitFor();
    assert.match(await tid('auto-tag-preview-results').innerText(), /Rack & Rind|Match: 96%/);
    await tid('auto-tag-allow-remote').click();
    await tid('ai-preview-confirm', body).click();
    await tid('auto-tag-enabled-editor').click();
    await click('Save');
    await txt('Filtered proofs').waitFor();
    await reload();
    const rule = (await rpc('auto_tags.list')).find((r) => r.name === 'Filtered proofs');
    assert(rule);
    record(149, 'Created a named rule and found it after reload.');
    assert.equal(rule.instruction, 'Find campaign proof artwork');
    mock(
      150,
      'Entered a plain-language instruction and verified the local keyword preview matched a campaign email.',
    );
    const tags = await rpc('tags.list');
    assert(JSON.stringify(tags).includes(rule.tagId));
    assert(JSON.stringify(tags).includes('Review pending'));
    assert.equal(rule.inboxAction, 'hide');
    record(152, 'Selected Hide from Inbox and verified the action in the saved rule.');
    const constraints = rule.constraints;
    for (const [n, key, value] of [
      [153, 'hasAttachments', true],
      [154, 'listIdPresent', false],
      [155, 'fromAddress', 'ana@sizzlemedia.co'],
      [156, 'fromDomain', 'sizzlemedia.co'],
    ]) {
      assert.equal(constraints[key], value);
      record(n, 'Filtered the preview by ' + key + ' = ' + value + ' and confirmed the saved condition.');
    }
    assert(Math.abs(rule.minConfidence - 0.8) < 0.001);
    record(157, 'Raised minimum confidence from 70% to 80% with the slider and verified it after reload.');
    assert(rule.allowRemote && rule.provider);
    mock(
      158,
      'Confirmed the remote-provider consent sheet and verified the rule retained the permission. Preview remained local.',
    );
    assert.equal(rule.enabled, true);
    const panel = c.locator('.auto-tag-rule').filter({ hasText: 'Filtered proofs' });
    await click('Edit', panel);
    await click('Backfill');
    await until(
      async () => Number((await rpc('tags.list')).find((t) => t.id === rule.tagId)?.count) > 0,
      'Sample backfill did not tag any mail',
    );
    await click('Undo');
    await until(
      async () => (await rpc('tags.list')).find((t) => t.id === rule.tagId)?.count === 0,
      'Undo did not remove assigned tags',
    );
    await click('Cancel');
    record(
      151,
      'Created and applied a new tag, verified backfill changed the tag count and undid the batch.',
    );
    const receive = async (count) => {
      await scene('test=alerts');
      const lab = body.locator('.lab-stack');
      await click('Receive sample message', lab);
      await until(
        async () =>
          /Print proof|delivered|notification|Received/i.test(await lab.locator('.lab-status').innerText()),
        'No sample delivery',
      );
      assert.equal((await rpc('tags.list')).find((t) => t.id === rule.tagId)?.count, count);
    };
    await receive(1);
    await scene('settings=auto-tags');
    await ready();
    await tid('auto-tag-enabled-' + rule.id).click();
    await until(
      async () => !(await rpc('auto_tags.list')).find((r) => r.id === rule.id).enabled,
      'Rule not disabled',
    );
    assert.deepEqual(
      (await rpc('auto_tags.list')).find((r) => r.id === rule.id).constraints,
      rule.constraints,
    );
    await receive(1);
    mock(
      159,
      'Enabled the rule, tagged a sample delivery, then disabled it and confirmed another delivery did not receive the tag.',
    );
  },
);

try {
  let i = 0;
  const jobs = cases.flatMap((t) => devices.map((d) => [d, t]));
  async function worker() {
    while (i < jobs.length) {
      const [d, t] = jobs[i++];
      await run(d, t);
    }
  }
  await Promise.all(Array.from({ length: Number(process.env.JOBS || 3) }, worker));
} finally {
  await browser.close();
}
const failures = results.filter(
  (r) =>
    devices.includes(r.device) && cases.some((t) => t.ids.includes(+r.id.slice(1))) && r.status === 'failed',
);
if (failures.length) {
  console.error('Failures', failures.length);
  process.exitCode = 1;
}
