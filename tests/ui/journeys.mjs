import { chromium, expect as playwrightExpect } from 'playwright/test';
import { layouts } from './inventory.mjs';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// As long as a step waits: a list can still be loading when the first check looks at it.
const expect = playwrightExpect.configure({ timeout: 10000 });

// Fail a journey whose outcome was already true at the first interaction.
// Playwright re-resolves the locator after each redraw, including replaced rows.
async function assertEffect(target, { state, name, value }, before) {
  if (state === 'visible' || state === 'hidden') {
    return (state === 'visible') !== before ? expect(target).toBeVisible() : expect(target).toBeHidden();
  }
  if (before && !(await target.count())) return;
  const check = before ? expect(target).not : expect(target);
  switch (state) {
    case 'checked':
      return check.toBeChecked();
    case 'unchecked':
      return check.toBeChecked({ checked: false });
    case 'text':
      return check.toHaveText(value);
    case 'attribute':
      return check.toHaveAttribute(name, value);
    case 'value':
      return check.toHaveValue(value);
    default:
      throw Error('Unsupported UI expectation ' + state);
  }
}

async function exercise(browser, url, device, path, diagnostic) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: device === 'ipad' ? 1360 : 960 },
    locale: 'en-US',
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    const route = new URL('mobile.html?' + path.route, url);
    route.searchParams.set('device', device);
    const response = await page.goto(route.href);
    if (!response?.ok()) throw Error('Could not load ' + route);
    const frame = page.frameLocator('iframe[title="MailVault"]');
    await frame.locator('#root').waitFor();
    const steps = path.steps.filter((step) => !step.only || step.only.includes(device));
    await frame.locator(steps[0].selector).waitFor();
    const target = frame.locator(path.expect.selector);
    await assertEffect(target, path.expect, true);
    for (const { selector, action, value } of steps) {
      const control = frame.locator(selector);
      if (action === 'select') await control.selectOption(value);
      else if (action === 'fill' || action === 'press') await control[action](value);
      else await control[action]();
    }
    await assertEffect(target, path.expect, false);
    if (errors.length) throw Error(errors.join('\n'));
  } catch (error) {
    await page.screenshot({ path: diagnostic, timeout: 3000 }).catch(() => {});
    throw error;
  } finally {
    await page.close();
  }
}

export async function runJourneys(url, cases, dir) {
  // A Claude cloud container brings its own Chromium, not the one this Playwright downloads.
  const cloud = '/opt/pw-browsers/chromium';
  const browser = await chromium.launch(
    !existsSync(chromium.executablePath()) && existsSync(cloud) ? { executablePath: cloud } : {},
  );
  const results = [];
  try {
    const queue = cases.flatMap((journey) => layouts.map((device) => [journey, device]));
    const worker = async () => {
      while (queue.length) {
        const [journey, device] = queue.shift();
        const result = {
          device,
          test: journey.filename,
          title: journey.title,
          covers: Object.keys(journey.covers),
        };
        // Before the run, so the report keeps the order of the cases.
        results.push(result);
        try {
          const diagnostic = join(dir, device + '-' + journey.filename.replace(/\.json$/, '.png'));
          await exercise(
            browser,
            url,
            device,
            device === 'desktop' ? journey.desktop : journey.mobile,
            diagnostic,
          );
          result.status = 'passed';
        } catch (error) {
          result.status = 'failed';
          result.detail = error.message;
          console.error(device, journey.filename, error.message);
        }
      }
    };
    await Promise.all(Array.from({ length: Number(process.env.JOBS || 3) }, worker));
  } finally {
    await browser.close();
    writeFileSync(join(dir, 'Journeys.json'), JSON.stringify(results, null, 2) + '\n');
  }
  if (results.some((r) => r.status !== 'passed')) throw Error('UI journey failures');
  console.log(results.length + ' additional layout checks passed.');
}
