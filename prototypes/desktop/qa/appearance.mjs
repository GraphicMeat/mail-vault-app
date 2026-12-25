// Every option of every Appearance tab, chosen in the demo: each must be drawn as chosen and change
// the app behind Settings (appearanceWalk.js). Run by tests/ui/run.mjs; on its own with URL= a
// served demo, SECTIONS= and DEVICES= to narrow.
import { createRequire } from 'node:module';
import { appearanceWalk } from './appearanceWalk.js';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');

const url = new URL(process.env.URL || 'http://127.0.0.1:5197/App/');
if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw Error('Use a loopback demo server.');
const devices = { desktop: '', iphone: '&layout=phone&screen=393x852' };
const sections = (process.env.SECTIONS || 'colors,text,window,sidebar,message-list,reading,date-time').split(',');
// Drawn by the system, not by the page: the Dock icon (appIconSettings.test.jsx) and the Linux menu
// bar (tests/e2e/linuxMenuBar.js).
const NATIVE = ['App icon', 'Menu bar'];
// Options that draw the same, and why. Anything else that does is a dead setting.
const EVERYWHERE = {
  // An HTML mail's signature folds alike in both (iframeQuoteFolding.js).
  'Signature Display': ['Smart = Collapsed'],
  // This machine is dark and in US English, so following it draws what those choices draw. A
  // custom date starts out as the system's (its field: appearanceOptions.test.jsx).
  Theme: ['System = Dark'],
  'Email viewer theme': ['Match app theme = Always dark'],
  // Single line takes two in a list under 480px (its hint says so), as wide as both lists get here.
  // The wide list is drawn in qa/preferences.mjs S19 and phoneRows.test.jsx.
  'Message rows': ['Two lines = Single line'],
  'Date Format': ['System Default (en-US) = Custom...'],
  'Time Format': ['System Default (en-US) = 12-hour (2:30 PM)'],
};
const SAME = {
  desktop: EVERYWHERE,
  iphone: {
    ...EVERYWHERE,
    // The list and the open message are never side by side (the page says so under Reading pane).
    'Reading pane': ['Beside the list = Below the list'],
    Highlighting: ["Follow the pointer = Mark what I'm reading"],
    // A phone's bar has no room for words beside icons (responsive.css).
    'Action button style': ['Icons only = Icons and labels'],
  },
};

const browser = await chromium.launch();
const problems = [];
let checked = 0;
async function walk(device, section) {
  const page = await browser.newPage({ viewport: device === 'desktop' ? { width: 1440, height: 960 } : { width: 393, height: 852 },
    reducedMotion: 'reduce', locale: 'en-US', colorScheme: 'dark' });
  const at = `${device} ${section}`;
  try {
    await page.goto(new URL(`index.html?platform=linux&settings=appearance&section=${section}${devices[device]}`, url).href);
    await page.getByTestId('settings-content').waitFor({ timeout: 30000 });
    await page.waitForTimeout(500);
    const results = await page.evaluate(appearanceWalk, { phone: device !== 'desktop', drawsSame: SAME[device], native: NATIVE });
    if (!results.length) problems.push(`${at}: no options found`);
    for (const { label, options, same, stuck } of results) {
      checked += options.length;
      if (stuck.length) problems.push(`${at}: ${label} did not show ${stuck.join(', ')} as chosen`);
      const dead = NATIVE.includes(label) ? [] : same.filter((pair) => !SAME[device][label]?.includes(pair));
      if (dead.length) problems.push(`${at}: ${label} changes nothing between ${dead.join('; ')}`);
    }
    console.log(at, results.map(({ label, options }) => `${label} (${options.length})`).join(', '));
  } catch (error) {
    problems.push(`${at}: ${error.message.split('\n')[0]}`);
  } finally {
    await page.close();
  }
}
const jobs = (process.env.DEVICES || Object.keys(devices).join(',')).split(',').flatMap((device) => sections.map((section) => [device, section]));
await Promise.all(Array.from({ length: 4 }, async () => { while (jobs.length) await walk(...jobs.shift()); }));
await browser.close();
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else console.log(`Appearance: ${checked} options chosen, each changes the app`);
