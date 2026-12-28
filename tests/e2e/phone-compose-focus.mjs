// npm run test:e2e:phone : in the phone's composer the letters go to the field the user is in, in
// WebKit (the iPhone's engine) and Chromium. The page takes the focus itself as a letter opens, and
// the editor mounts later: neither may take it from a field tapped meanwhile.
// ROUNDS=20 repeats every case.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { servePhone } from './phoneServer.js';

const ROUNDS = Number(process.env.ROUNDS) || 1;
const SUBJECT = 'Quarterly numbers';
const ADDRESS = 'ann@example.com';

const field = (page, name) => (name === 'body'
  ? page.getByTestId('compose-body').getByRole('textbox') : page.getByTestId(`compose-${name}`));
// Real keys, to whatever has the focus: `fill` would name the field.
const type = (page, text) => page.keyboard.type(text, { delay: 5 });
async function tap(page, name) {
  const target = field(page, name);
  await target.waitFor();
  const box = await target.boundingBox();
  await page.touchscreen.tap(box.x + box.width / 2, box.y + Math.min(box.height / 2, 20));
}
async function letter(page) {
  return {
    to: await field(page, 'to').getAttribute('data-value'),
    subject: await field(page, 'subject').inputValue(),
    body: (await field(page, 'body').innerText()).trim(),
  };
}
const openNew = (page) => page.locator('.compact-compose').tap();
async function openReply(page) {
  await page.evaluate(() => {
    const { invoke } = window.__TAURI__.core;
    window.__TAURI__.core.invoke = async (command, args) => (args?.method === 'mobile.compose.prepare'
      ? { to: 'ann@example.com', subject: 'Re: Invoice', quoteText: 'Invoice attached.' } : invoke(command, args));
  });
  await page.getByTestId('row-subject').first().tap();
  await page.locator('[data-mail-reader] .email-action-bar [data-quick-action="reply"]').tap();
}
// The user is in Subject before the letter's own first focus: a tap waiting on a busy main thread
// lands between the first paint and the effects.
const subjectFirst = (page) => page.evaluate(() => {
  new MutationObserver((_, seen) => {
    const subject = document.querySelector('[data-testid="compose-subject"]');
    if (!subject) return;
    seen.disconnect();
    subject.focus();
  }).observe(document.body, { childList: true, subtree: true });
});
// Three quarters of the main thread gone.
const slow = (page) => page.evaluate(() => {
  setInterval(() => { const end = performance.now() + 60; while (performance.now() < end); }, 80);
});

async function hop(page) {
  await tap(page, 'to');
  await type(page, ADDRESS);
  await tap(page, 'subject');
  await type(page, 'Quarterly');
  await tap(page, 'body');
  await type(page, 'Dear Ann');
  await tap(page, 'subject');
  await type(page, ' numbers');
}

// A reply's Subject has its text already, and the caret where the tap put it.
async function inReply(page) {
  const { subject, body } = await letter(page);
  assert.ok(subject.includes(SUBJECT) && !body, JSON.stringify({ subject, body }));
}

const cases = {
  'typed at once, a new letter goes to To': async (page) => {
    await openNew(page);
    await page.waitForFunction(() => document.activeElement?.dataset.testid === 'compose-to', null, { polling: 'raf' });
    await type(page, ADDRESS);
    assert.deepEqual(await field(page, 'to').inputValue(), ADDRESS);
  },
  'Subject tapped as the letter opens': async (page) => {
    await openNew(page);
    await tap(page, 'subject');
    await type(page, SUBJECT);
    assert.deepEqual(await letter(page), { to: '', subject: SUBJECT, body: '' });
  },
  'Subject tapped as the letter opens, on a slow phone': async (page) => {
    await slow(page);
    await openNew(page);
    await tap(page, 'subject');
    await type(page, SUBJECT);
    assert.deepEqual(await letter(page), { to: '', subject: SUBJECT, body: '' });
  },
  'Subject has the focus before the letter takes it': async (page) => {
    await subjectFirst(page);
    await openNew(page);
    await field(page, 'subject').waitFor();
    await page.waitForTimeout(50);
    await type(page, SUBJECT);
    assert.deepEqual(await letter(page), { to: '', subject: SUBJECT, body: '' });
  },
  'To, Subject and the text tapped in turn': async (page) => {
    await openNew(page);
    await hop(page);
    assert.deepEqual(await letter(page), { to: ADDRESS, subject: SUBJECT, body: 'Dear Ann' });
  },
  'the same on a slow phone': async (page) => {
    await slow(page);
    await openNew(page);
    await hop(page);
    assert.deepEqual(await letter(page), { to: ADDRESS, subject: SUBJECT, body: 'Dear Ann' });
  },
  'Subject has the focus before the editor of a reply takes it': async (page) => {
    await subjectFirst(page);
    await openReply(page);
    await field(page, 'body').waitFor();
    await page.waitForTimeout(100);
    await type(page, SUBJECT);
    await inReply(page);
  },
  'Subject tapped as a reply opens': async (page) => {
    await openReply(page);
    await tap(page, 'subject');
    await type(page, SUBJECT);
    await inReply(page);
  },
  'Subject tapped as a reply opens, on a slow phone': async (page) => {
    await slow(page);
    await openReply(page);
    await tap(page, 'subject');
    await type(page, SUBJECT);
    await inReply(page);
  },
  'the fields line up with From, their text clear of the focus ring': async (page) => {
    await openNew(page);
    await field(page, 'to').waitFor();
    for (const name of ['to', 'subject']) {
      await field(page, name).focus();
      const seen = await field(page, name).evaluate((input) => {
        const row = input.closest('.compose-addresses > div');
        const box = (el) => el.getBoundingClientRect();
        const middle = (el) => box(el).top + box(el).height / 2;
        const text = document.createRange();
        text.selectNodeContents(row.querySelector('label'));
        const style = getComputedStyle(input);
        const picker = row.querySelector('button');
        return {
          left: box(input).left - box(document.querySelector('[data-testid="compose-from"]')).left,
          ringInside: parseFloat(style.outlineOffset) <= -parseFloat(style.outlineWidth),
          padded: parseFloat(style.paddingLeft) >= 8 && parseFloat(style.paddingRight) >= 8,
          label: Math.abs(middle(text) - middle(input)) <= 1,
          picker: !picker || Math.abs(middle(picker) - middle(input)) <= 1,
        };
      });
      assert.deepEqual(seen, { left: 0, ringInside: true, padded: true, label: true, picker: true }, name);
    }
  },
};

const phone = await servePhone();
const failures = [];
try {
  for (const engine of [webkit, chromium]) {
    const browser = await engine.launch();
    try {
      for (const [name, run] of Object.entries(cases)) {
        let failed = 0;
        for (let round = 0; round < ROUNDS; round++) {
          // The first letter of a session, while its code still loads.
          const page = await browser.newPage({
            viewport: { width: 375, height: 667 }, screen: { width: 375, height: 667 },
            deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US',
          });
          page.setDefaultTimeout(10000);
          await page.addInitScript(() => { window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }; });
          try {
            await page.goto(phone.url);
            await page.getByTestId('email-row').first().waitFor();
            await run(page);
          } catch (error) {
            if (!failed++) failures.push(`${engine.name()}: ${name}: ${error.message}`);
          } finally {
            await page.close();
          }
        }
        console.log(`${engine.name()}: ${name}: ${ROUNDS - failed}/${ROUNDS}`);
      }
    } finally {
      await browser.close();
    }
  }
  assert.deepEqual(failures, []);
} finally {
  await phone.close();
}
