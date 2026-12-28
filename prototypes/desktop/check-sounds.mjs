// Playwright checks against an isolated, loopback-only browser demo.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = new URL(process.env.URL || 'http://127.0.0.1:5199/');
if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a loopback demo server.');
const browser = await chromium.launch();
const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1320, height: 980 } });
page.setDefaultTimeout(20000);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
// Observe real samples at the destination without changing playback or volume.
await page.addInitScript(() => {
  const connect = AudioNode.prototype.connect;
  window.sampleMeters = [];
  AudioNode.prototype.connect = function (target, ...args) {
    if (target === this.context.destination) {
      const meter = this.context.createAnalyser();
      meter.fftSize = 32768;
      meter.peak = 0;
      connect.call(this, meter);
      window.sampleMeters.push(meter);
    }
    return connect.call(this, target, ...args);
  };
  // Keep each peak: on a slow machine a chime can end before the check looks at it.
  setInterval(() => {
    for (const meter of window.sampleMeters) {
      const samples = new Float32Array(meter.fftSize);
      meter.getFloatTimeDomainData(samples);
      meter.peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), meter.peak);
    }
  }, 100);
  window.measureSignal = () => window.sampleMeters.splice(0).map((meter) => meter.peak);
});

const open = (path) => page.goto(new URL(path, url).href);
const advanced = '?settings=mail-preferences&section=notifications';
const button = (where) => where.getByRole('button', { name: 'Preview sound' });
async function play(where, expected) {
  const preview = button(where);
  await preview.click();
  await where.locator('.mail-chime-button[aria-busy=false]').waitFor();
  await page.waitForTimeout(145);
  const levels = await preview.evaluate(() => window.measureSignal());
  assert.equal(levels.length, expected);
  assert.ok(Math.max(...levels) > 0.015, 'The browser rendered a silent preview');
  assert.equal(await where.getByRole('alert').count(), 0);
}
async function choose(name) {
  await page.locator('#new-email-sound').click();
  await page.getByRole('option', { name, exact: true }).click();
}

try {
  await open(advanced);
  for (const [name, parts] of Object.entries({ Glass: 4, Ping: 3, Pop: 2, Purr: 6, Tink: 3 })) {
    await choose(name);
    await play(page, parts);
  }
  await choose('Off');
  assert.equal(await button(page).isDisabled(), true);
  console.log('Verified audio output for all five chimes and disabled preview for Off.');
  await choose('Ping');
  await page.waitForTimeout(750);
  await open('?test=alerts');
  const dialog = page.locator('dialog.desk-sheet');
  async function receive(outcome, expectedSounds) {
    await dialog.getByRole('button', { name: 'Receive sample message' }).click();
    await dialog.locator('.lab-status').filter({ hasText: outcome }).waitFor();
    assert.equal(await page.evaluate(() => window.measureSignal().length), expectedSounds);
  }
  await receive('Ping', 3);
  await dialog.getByLabel(/Quiet hours/).check();
  await receive('Quiet hours', 0);
  await dialog.getByLabel('System permission').selectOption({ label: 'Denied' });
  await receive('Permission denied', 0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  const rows = page.locator('.ios-mail .ios-row').filter({ hasText: 'Print proof ' });
  await rows.nth(2).waitFor();
  await page.reload();
  await rows.nth(2).waitFor();
  await rows.first().click();
  await page
    .getByText(/^proof-\d+\.pdf$/)
    .first()
    .waitFor();
  console.log('Verified inbox delivery, saved sound and suppressed notifications.');
  await open('?profile=regular&tier=regular&settings=mail-preferences');
  await play(page, 4);
  for (const device of ['iphone', 'ipad', 'fold-open', 'fold-closed']) {
    await open('mobile.html' + advanced + '&device=' + device);
    const frame = page.frameLocator('iframe[title=MailVault]');
    await play(frame, 4);
  }
  assert.deepEqual(errors, []);
  console.log(
    'Passed all five rendered chimes, Off, saved selection, delivery and suppression, persisted inbox and attachment, Regular settings, and four mobile layouts.',
  );
} finally {
  await browser.close();
}
