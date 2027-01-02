// The whole window of today's MailVault with made-up mail at 1440x900, one mail open: its three panes
// as JSON and a picture (data/window.<theme>.*), and what it asked of the helper program for each
// action in ACTIONS (data/calls.json).
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build, NOW, open, STILL } from './lib/browser.mjs';
import { callLines, keep } from './lib/calls.mjs';
import { lines } from './lib/json.mjs';
import { part, shoot } from './lib/look.mjs';

const MAIL = 'Sunday lunch at ours';
const PANES = { sidebar: '[data-testid=sidebar]', list: '[data-mail-list]', reader: '[data-mail-reader]' };
const ACTIONS = {
  'open a mail': page => page.locator('[data-testid=email-row]', { hasText: MAIL }).click(),
  'star the open mail': page => page.locator('[data-mail-reader] button', { hasText: 'Star' }).first().click(),
};
// Asked by the clock, whatever a person does.
const BY_ITSELF = ['sync.events', 'daemon.heartbeat'];
const data = name => new URL(`data/${name}`, import.meta.url);

// Until nothing more is asked: three made-up seconds at a time, so the app's own pauses take none of ours.
async function settle(page) {
  for (let before = -1, now = 0; before !== now;) {
    before = now;
    await page.clock.runFor(3000);
    await page.waitForTimeout(250);
    now = await page.evaluate(() => __calls.length);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  build();
  for (const mode of ['light', 'dark']) {
    const tab = await open({ width: 1440, height: 900, colorScheme: mode });
    const { page, cdp } = tab;
    try {
      await page.clock.install({ time: NOW });
      await page.goto(`${tab.url}/window.html`);
      await page.addStyleTag({ content: STILL });
      await page.waitForSelector('[data-testid=email-row]');
      await settle(page);
      const calls = {};
      const read = async state => {
        const parts = {};
        for (const [name, where] of Object.entries(PANES)) {
          await page.evaluate(w => { document.querySelector('[data-part]')?.removeAttribute('data-part'); document.querySelector(w).setAttribute('data-part', ''); }, where);
          parts[`window.${name}.${state}`] = part(await shoot(cdp), 'data-part');
        }
        return parts;
      };
      const parts = await read('rest');
      for (const [name, act] of Object.entries(ACTIONS)) {
        await page.evaluate(() => { __calls.length = 0; });
        await act(page);
        await page.mouse.move(1000, 700);
        await settle(page);
        calls[name] = keep(await page.evaluate(() => __calls)).filter(c => !BY_ITSELF.includes(c.method));
        if (name === 'open a mail') {
          Object.assign(parts, await read('open'));
          await page.screenshot({ path: fileURLToPath(data(`window.blue-${mode}.png`)) });
        }
      }
      writeFileSync(data(`window.blue-${mode}.json`), lines(parts));
      if (mode === 'light') writeFileSync(data('calls.json'), callLines(calls));
      console.log(`blue-${mode}: ${Object.values(parts).map(p => p.draws.length).join(', ')} drawn things; calls: ${Object.values(calls).map(c => c.length).join(', ')}`);
    } finally { await tab.close(); }
  }
}
