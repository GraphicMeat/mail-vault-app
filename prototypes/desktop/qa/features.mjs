// Run from the packaged preview. Every case gets a fresh browser context with fictional mail.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { monitorWorkspace } from './workspace-load.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = new URL(process.env.URL || 'http://127.0.0.1:5197/App/');
if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a loopback demo server.');
const devices = (process.env.DEVICES || 'desktop,iphone,ipad,fold-open,fold-closed').split(',');
const only = process.env.ONLY?.split(',').map(Number);
const output = process.env.OUTPUT || join(tmpdir(), 'df98-features.json');
const results =
  (only || process.env.DEVICES) && existsSync(output) ? JSON.parse(readFileSync(output, 'utf8')) : [];
const browser = await chromium.launch();
const tests = [];
const test = (n, query, detail, run, status = 'passed') => {
  if (!only || only.includes(n)) tests.push({ id: 'M' + n, query, detail, run, status });
};
const mock = (n, key, detail, run) => test(n, 'test=' + key, detail, run, 'simulated');
async function exercise(device, { id, query, detail, run, status }) {
  const p = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    locale: 'en-US',
    reducedMotion: 'reduce',
  });
  p.setDefaultTimeout(10000);
  const errors = [];
  const assetFailures = monitorWorkspace(p, errors);
  p.on('pageerror', (e) => errors.push(e.message));
  // Keep this test independent of the host clipboard.
  await p.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value) => {
          window.copiedText = value;
        },
      },
    }),
  );
  const f = p.frameLocator('iframe[title="MailVault"]'),
    $ = (q) => f.locator(q),
    tid = (n) => f.getByTestId(n),
    btn = (n) => f.getByRole('button', { name: n, exact: typeof n === 'string' }).first(),
    t = (n) => f.getByText(n, { exact: typeof n === 'string' }).first(),
    c = (n) => btn(n).click(),
    see = (n) => t(n).waitFor(),
    wait = (ms) => p.waitForTimeout(ms);
  const sheet = $('dialog.desk-sheet'),
    done = () => sheet.locator('.desk-primary').click(),
    lab = $('.lab-stack'),
    list = $('.ios-mail .ios-row'),
    reader = $('[data-mail-reader]').first();
  const go = async (q) => {
    const response = await p.goto(new URL('mobile.html?device=' + device + '&' + q, url).href, {
      timeout: 20000,
    });
    assert(response?.ok(), 'Could not open demo wrapper: HTTP ' + response?.status() + ' at ' + p.url());
    await $(q.includes('test=') ? '.lab-stack' : q.includes('settings=') ? '.settings-window' : '#root')
      .first()
      .waitFor({ timeout: 15000 });
    await wait(340);
    if (q.includes('settings=')) {
      await $('body').evaluate(() => document.activeElement?.blur());
      await wait(300);
    }
  };
  const select = (index, value) => lab.locator('select').nth(index).selectOption(value);
  const action = (n) =>
    lab
      .getByRole('button', { name: n, exact: typeof n === 'string' })
      .first()
      .click();
  const expect = (n) =>
    lab
      .getByText(n, { exact: typeof n === 'string' })
      .first()
      .waitFor();
  try {
    await go(query);
    await run({
      p,
      f,
      $,
      tid,
      btn,
      t,
      c,
      see,
      wait,
      sheet,
      done,
      lab,
      list,
      reader,
      go,
      select,
      action,
      expect,
      device,
    });
    assert.deepEqual(errors, []);
  } catch (e) {
    status = 'failed';
    detail = [...assetFailures.slice(0, 3), ...errors.slice(0, 2), e.stack || e.message]
      .join('\n')
      .split('\n')
      .slice(0, 13)
      .join(' ')
      .replace(/\x1B\[[0-9;]*m/g, '')
      .slice(0, 1250);
    const state = await $('body')
      .evaluate((el) =>
        [
          el.innerText.slice(-2100),
          ...Array.from(
            el.querySelectorAll('button,input,textarea,select,[role=button],[data-testid],[contenteditable]'),
          )
            .filter((e) => e.getBoundingClientRect().width > 0)
            .map(
              (e) =>
                (e.dataset.testid ? e.dataset.testid + '#' : '') +
                (e.ariaLabel || e.title || e.placeholder || e.innerText?.trim().slice(0, 40) || e.nodeName),
            ),
        ].join(' | '),
      )
      .catch(() => null);
    if (state) writeFileSync(join(tmpdir(), 'features-' + device + '-' + id + '.log'), state);
  } finally {
    await p.close();
  }
  const row = { device, id, status, detail };
  const previous = results.findIndex((r) => r.id === id && r.device === device);
  if (previous === -1) results.push(row);
  else results[previous] = row;
  writeFileSync(output, JSON.stringify(results, null, 2) + '\n');
  console.log(device, id, status, status === 'failed' ? detail : '');
  return status !== 'failed';
}

mock(
  10,
  'code',
  'Copied the six-digit sample to an isolated clipboard, dismissed the code and restored it.',
  async ({ action, lab, expect }) => {
    await action('Copy sample code');
    await expect('Sample copied.');
    assert.equal(await lab.evaluate(() => window.copiedText), '813204');
    await action('Dismiss');
    assert.equal(await lab.getByText('813 204').count(), 0);
    await action('Show again');
    await expect('813 204');
  },
);
mock(
  13,
  'ai',
  'Blocked an unapproved request, tried a failed provider, inserted a formal rewrite and undid it.',
  async ({ action, lab, select, expect }) => {
    await select(0, 'Endpoint offline');
    assert(await lab.getByText('Rewrite sample').isDisabled());
    await lab.locator('input').check();
    await action('Rewrite sample');
    await expect(/Connection failed/);
    await select(0, 'On device');
    await select(1, 'Formal');
    await action('Rewrite sample');
    await action('Replace draft');
    assert.match(await lab.locator('.lab-card').innerText(), /Dear Nell/);
    await action('Undo replacement');
    assert.match(await lab.locator('.lab-card').innerText(), /Hi Nell/);
  },
);
mock(
  14,
  'schedule',
  'Advanced the scheduled delivery clock. One or more queued messages reached demo Sent.',
  async ({ action, expect }) => {
    await action('Advance to selected time');
    await expect(/[1-9] delivered to demo Sent/);
  },
);
mock(
  16,
  'queue',
  'Queued a message offline, retried after rejection, then delivered it to demo Sent.',
  async ({ action, select, expect }) => {
    await action('Send sample');
    await action('Send now');
    await expect(/In Outbox/);
    await select(-1, 'Reject send');
    await action('Retry');
    await expect(/Rejected by/);
    await select(-1, 'Online');
    await action('Retry');
    await expect(/Saved to demo Sent/);
  },
);
mock(
  17,
  'queue',
  'Edited a draft and invoked Undo during the send countdown. The draft retained the new text.',
  async ({ action, lab, expect }) => {
    const input = lab.locator('textarea');
    await input.fill('Sample proof edit');
    await action('Send sample');
    await expect(/Sending in/);
    await action('Undo send');
    assert.equal(await input.inputValue(), 'Sample proof edit');
  },
);
mock(
  31,
  'setup&profile=empty',
  'Tested IMAP and JMAP connections, expired credentials and reconnected.',
  async ({ action, select, expect }) => {
    await action('Test connection');
    await expect(/Connected to/);
    await select(0, '1');
    await action('Test connection');
    await expect(/Connected to/);
    await action('Expire credentials');
    await expect(/Sync paused/);
    await action('Reconnect');
    await expect(/Connected to/);
  },
);
mock(
  32,
  'offline',
  'Marked a mixed batch offline, retried with one unavailable account, then recovered only the remaining message.',
  async ({ action, select, expect }) => {
    await action('Mark three as read');
    await expect(/2 skipped/);
    await select(0, 'Account unavailable');
    await action('Retry skipped');
    await expect(/1 skipped/);
    await select(0, 'Online');
    await action('Retry skipped');
    await expect(/1 newly marked read · 0 skipped/);
  },
);
mock(
  34,
  'plans',
  'Changed the distribution, released a device at the plan limit and verified the activation message.',
  async ({ action, select, expect }) => {
    await select(0, 'Direct');
    await action('Device limit reached');
    await select(-1, 'Home computer');
    await action('Remove Home computer');
    await expect(/Home computer has been removed/);
  },
);
mock(
  36,
  'transfer',
  'Expired and renewed a handoff, rejected an incorrect code and accepted a matching one.',
  async ({ lab, action, expect }) => {
    await action('Create transfer code');
    await action('Expire code');
    await expect(/code expired/);
    await action('Create another code');
    await action('Simulate QR scan');
    const code = (await lab.locator('strong').innerText()).match(/\d{6}/)[0];
    await lab.locator('input').fill(code === '111111' ? '222222' : '111111');
    await expect(/Codes do not match/);
    await lab.locator('input').fill(code);
    await action('Confirm transfer');
    await expect(/Transfer accepted/);
  },
);
const outlook = async ({ select, action, expect }) => {
  await select(0, '3');
  await select(1, 'IMAP');
  await action(/Microsoft/);
  await action('Cancel');
  await expect(/Sign-in canceled/);
  await action(/Microsoft/);
  await action('Allow access');
  await expect(/using IMAP/);
};
mock(
  43,
  'setup',
  'Selected Microsoft 365 and IMAP, canceled sign-in and retried with access granted.',
  outlook,
);
test(
  62,
  'settings=accounts&section=connection',
  'Switched a Microsoft account to Graph, reopened the mailbox, used the IMAP banner to switch back and verified the banner disappeared.',
  async ({ tid, f, wait, go, $ }) => {
    const choose = async (root, name, value) => {
      await root.getByRole('button', { name }).first().click();
      await f.getByRole('option').filter({ hasText: value }).first().click();
      await wait(190);
    };
    const panel = tid('ms-transport-section');
    const save = async (choice) => {
      await choose(panel, /Connect over|IMAP|Microsoft Graph/, choice);
      await panel.locator('button').last().click();
      await tid('ms-transport-current').filter({ hasText: choice }).waitFor();
      await wait(500);
      await $('body').evaluate(() => window.__MAILVAULT_DEMO__.flush());
      await go('thread=none');
      await tid('row-sender').first().waitFor();
    };
    await choose(tid('settings-content'), /Sample connection|Prime Cut Studio · Password/, 'Microsoft');
    await save('Graph');
    const banner = tid('graph-imap-banner');
    await banner.getByRole('button').first().click();
    await save('IMAP');
    await banner.waitFor({ state: 'hidden' });
  },
  'simulated',
);
mock(
  58,
  'alerts',
  'Simulated denied notification permission and verified inbox delivery still took place.',
  async ({ select, action, expect }) => {
    await select(-1, 'Denied');
    await action('Receive sample message');
    await expect(/Delivered to Inbox/);
  },
);
mock(
  64,
  'archive',
  'Interrupted verification and removed only verified server copies. Four unverified copies stayed on the server.',
  async ({ select, action, expect }) => {
    await select(-1, 'verify');
    await action('Archive, back up and delete');
    await action('Review verified copies only');
    await action('Remove verified copies');
    await expect(/2 removed · 4 left on server/);
  },
);
mock(
  65,
  'import',
  'Simulated PST, OST and OLM imports with duplicate skipping, then imported Thunderbird with both copies retained.',
  async ({ select, action, expect }) => {
    for (const [key, name] of [
      ['pst', 'Outlook PST'],
      ['ost', 'Outlook OST'],
      ['olm', 'Outlook OLM'],
      ['thunderbird', 'Thunderbird'],
    ]) {
      await select(0, key);
      if (key === 'thunderbird') await select(-2, 'keep');
      await action('Import ' + name);
      await expect(key === 'thunderbird' ? /6 copies verified · 0 skipped/ : /5 copies verified · 1 skipped/);
      await action('Start over');
    }
  },
);
mock(
  67,
  'permissions',
  'Denied mock credential access, retried and unlocked, then locked the vault again.',
  async ({ lab, action, expect }) => {
    await lab.locator('.lab-action.primary').click();
    await action('Deny');
    await expect(/Access denied/);
    await action('Retry');
    await action('Allow');
    await expect('Access granted');
    await action('Lock again');
    await expect(/Sync and scheduled sends are paused/);
  },
);
mock(
  68,
  'system',
  'Closed to the Windows tray, reopened, simulated a blocked update service and restarted after recovery.',
  async ({ lab, action, expect, select }) => {
    await select(0, 'Windows');
    await lab.locator('input').first().check();
    await action('Close window');
    await expect('Background · tray');
    await action('Reopen MailVault');
    await expect('Open');
    const fail = lab.locator('input').last();
    await fail.check();
    await action('Check for updates');
    await expect(/Service unavailable/);
    await fail.uncheck();
    await action('Check for updates');
    await action('Restart preview');
    await expect(/Restarted/);
  },
);
mock(
  69,
  'renderer',
  'Simulated a renderer failure and verified browser fallback and retry. Native GPU rendering is outside this preview.',
  async ({ action, expect }) => {
    await action('Simulate renderer failure');
    await expect(/HTML reader selected/);
    await action('Retry native engine');
    await expect(/Using the browser HTML reader/);
  },
);

test(
  70,
  'settings=accounts&section=devices',
  'Scanned a sample settings code and saw what each part would add or replace before copying.',
  async ({ c, see, $ }) => {
    await c(/Scan QR code/);
    await $('#settings-scan-password').fill('demo-transfer');
    await c('Continue');
    await see(/1 new template/);
    await see(/Replaces the choices on this device/);
    await c('Copy to this device');
    await see(/Copied\. This device now has/);
  },
  'simulated',
);

await import('./features-mail.mjs').then(({ register }) => register({ test, mock }));
try {
  const queue = devices.flatMap((device) => tests.map((entry) => [device, entry]));
  const worker = async () => {
    while (queue.length) if (!(await exercise(...queue.shift()))) process.exitCode = 1;
  };
  await Promise.all(Array.from({ length: Number(process.env.JOBS || 3) }, worker));
} finally {
  await browser.close();
}
