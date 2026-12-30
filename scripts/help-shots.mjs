#!/usr/bin/env node
/**
 * Performs the steps of every help page on the computer and phone layouts of the shared UI (the preview
 * of prototypes/desktop, fictional mail) and photographs them. A step whose control is gone fails here.
 *   node scripts/help-shots.mjs [slug ...]          --check: perform only, write no pictures
 *   --lang=de,fr or --lang=all: pictures of those languages, into website/assets/help/<locale>/. The fictional
 *   mail in them is English in the preview; website/src/help/i18n/<locale>/_mail.json has it translated.
 *   --words=<file>: also list every text on the pictures, to find what _mail.json lacks.
 */
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LANGUAGES, labels, pictured, loadHelp, speak } from './build-help.mjs';

const check = process.argv.includes('--check');
const asked = process.argv.find(a => a.startsWith('--lang='))?.slice(7);
const languages = !asked ? [''] : asked === 'all' ? LANGUAGES : asked.split(',').map(l => l === 'en' ? '' : l);
const wordsFile = process.argv.find(a => a.startsWith('--words='))?.slice(8);
const seen = {};
const only = process.argv.slice(2).filter(a => !a.startsWith('--'));
const temp = mkdtempSync(join(tmpdir(), 'mv-help-'));
const configFile = 'prototypes/desktop/vite.config.mjs';
let url = process.env.PREVIEW_URL, server;
if (!url) {
  await build({ configFile, logLevel: 'error', build: { outDir: join(temp, 'app') } });
  server = await preview({ configFile, logLevel: 'error', build: { outDir: join(temp, 'app') }, preview: { port: 0, host: '127.0.0.1' } });
  url = server.resolvedUrls.local[0];
}
const cloud = '/opt/pw-browsers/chromium';
/** {catalog.key} in a selector is the label in the language of the picture. */
const find = selector => labels(selector, label => label.replaceAll('"', '\\"'));
const browser = await chromium.launch(!existsSync(chromium.executablePath()) && existsSync(cloud) ? { executablePath: cloud } : {});

async function perform(page, task, device, theme, { dir, app: language }, mail) {
  const tab = await browser.newPage({ viewport: device === 'phone' ? { width: 900, height: 960 } : { width: 1000, height: 694 }, deviceScaleFactor: 2, locale: language === 'en' ? 'en-US' : language, timezoneId: 'Europe/Copenhagen', reducedMotion: 'reduce' });
  tab.setDefaultTimeout(30000);
  try {
    // A weekday morning, so every snooze choice is on offer and the pictures do not change by the hour.
    await tab.clock.setFixedTime(new Date('2027-01-06T10:24:00+01:00'));
    await tab.goto(`${url.replace(/\/?$/, '/')}mobile.html?${task.route}&lang=${language}&theme=${theme}&help=1&device=${device === 'phone' ? 'iphone' : 'desktop'}`);
    const screen = tab.locator('iframe[title="MailVault"]');
    const app = tab.frameLocator('iframe[title="MailVault"]');
    await app.locator('#root').waitFor();
    for (const step of task.steps) for (const { selector, action, value, only } of step.do || []) {
      if (only && only !== device) continue;
      const control = app.locator(find(selector));
      // What is typed is in the picture's language; a search must find the English mail.
      if (action === 'fill') await control.fill(/search/i.test(selector) ? value : mail[value] || value);
      else if (action === 'press') await control.press(value);
      else await control[action]();
    }
    if (task.expect) await app.locator(find(task.expect)).first().waitFor();
    if (check || !task.shot) return;
    await tab.waitForTimeout(900);
    for (const { selector, action } of task.shot.before || []) await app.locator(find(selector))[action]();
    await tab.waitForTimeout(300);
    // Found before the mail is translated: a selector may name an English subject.
    const marks = [];
    for (const [i, { mark, markAt }] of task.steps.entries()) if (mark) marks.push([await app.locator(find(mark)).first().elementHandle(), i + 1, markAt]);
    if (dir || wordsFile) for (const frame of tab.frames().slice(1)) {
      const found = await frame.evaluate(mail => {
        const texts = [];
        const nodes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        const put = (text, set) => {
          const words = text.trim();
          if (!words) return;
          texts.push(words);
          const [, reply, rest] = words.match(/^(Re: )?([\s\S]*)$/);
          if (mail[rest]) set(text.replace(words, () => (reply || '') + mail[rest]));
        };
        while (nodes.nextNode()) {
          const node = nodes.currentNode;
          if (/^(SCRIPT|STYLE)$/.test(node.parentElement?.tagName) || !node.parentElement?.getClientRects().length) continue;
          put(node.data, text => { node.data = text; });
        }
        (window.putFields = () => { for (const field of document.querySelectorAll('input:not([type=checkbox],[type=radio],[type=range]), textarea')) put(field.value, text => { field.value = text; }); })();
        return texts;
      }, mail).catch(() => []);
      for (const text of found) (seen[dir || 'en'] ??= {})[text] ??= page.slug;
    }
    for (const [control, number, markAt] of marks) {
      await control.evaluate((el, [n, where]) => {
        let box = el.getBoundingClientRect();
        if (where === 'text' || where === 'after') { const words = document.createRange(); words.selectNodeContents(el); box = words.getBoundingClientRect(); }
        // Left of the control, on its corner when it starts at the edge, or in the empty middle of a row.
        const left = where === 'after' ? box.right + 8 : where === 'middle' || where === 'above' ? box.x + box.width / 2 - 12 : box.x > 34 ? box.x - 28 : box.x + 4;
        const top = where === 'above' ? box.y - 21 : box.y + Math.min(box.height, 60) / 2 - 12;
        const badge = document.createElement('div');
        badge.textContent = n;
        badge.style.cssText = `position:fixed;z-index:2147483647;left:${left}px;top:${top}px;width:24px;height:24px;border-radius:50%;background:#4f46df;color:#fff;font:650 13px/24px Inter,system-ui,sans-serif;text-align:center;box-shadow:0 0 0 2px #fff,0 2px 6px rgb(0 0 0/.35);pointer-events:none`;
        ([...document.querySelectorAll('dialog[open]')].pop() || document.body).append(badge);
      }, [number, markAt]);
    }
    // The preview's own tools are not part of the app.
    await app.locator('body').evaluate(() => {
      for (const el of document.querySelectorAll('button')) if (el.textContent.trim() === 'Test center') el.parentElement.style.visibility = 'hidden';
    });
    const folder = `website/assets/help/${dir && dir + '/'}${page.slug}`;
    mkdirSync(folder, { recursive: true });
    const [x, y, w, h] = task.shot.clip || [];
    const size = device === 'computer' && w ? ['-crop', `${w * 2}x${h * 2}+${x * 2}+${y * 2}`, '+repage'] : ['-resize', device === 'phone' ? '786x' : '2000x'];
    // Eight more languages of every picture: three quarters of the size reads as well and keeps the site smaller.
    if (dir) size.push('-resize', '75%');
    const shoot = async theme => {
      const raw = join(temp, `${dir}-${page.slug}-${task.shot.id}-${device}-${theme}.png`);
      // The app may have drawn a field again since.
      await app.locator('html').evaluate(() => window.putFields?.());
      await screen.screenshot({ path: raw });
      execFileSync('convert', [raw, ...size, '-quality', '84', join(folder, `${task.shot.id}-${device}-${theme}.webp`)]);
      rmSync(raw);
    };
    await shoot(theme);
    // Dark is one attribute, except in the frame of an email's text, which is drawn for one theme.
    if (theme !== 'light' || tab.frames().length > 2) return;
    await app.locator('html').evaluate(el => el.setAttribute('data-theme', 'dark'));
    await tab.waitForTimeout(400);
    await shoot('dark');
    return 'both';
  } finally {
    await tab.close();
  }
}

let failed = 0;
for (const dir of languages) {
  // One language at a time: it is what the labels in the selectors are looked up in.
  const tongue = speak(dir);
  const file = `website/src/help/i18n/${dir}/_mail.json`;
  const mail = dir && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const jobs = loadHelp().pages.filter(p => !only.length || only.includes(p.slug))
    .flatMap(page => page.tasks.filter(t => t.route && (check || t.shot || !dir)).flatMap(task => pictured(task).flatMap(device => [[page, task, device, 'light']])));
  await Promise.all([1, 2, 3].map(async () => {
    for (let job; (job = jobs.shift());) {
      const [page, task, device, theme] = job;
      const name = `${dir || 'en'} ${page.slug} > ${task.title} (${device}, ${theme})`;
      // A busy machine is no broken step: a step has failed when it fails twice.
      for (let turn = 1; turn < 3; turn++) {
        try {
          const done = await perform(...job, tongue, mail);
          console.log('ok  ', name);
          if (!check && task.shot && theme === 'light' && !done) jobs.push([page, task, device, 'dark']);
          break;
        } catch (error) {
          if (turn < 2) continue;
          failed++;
          console.error('FAIL', name, error.message.split('\n').slice(0, 3).join(' '));
        }
      }
    }
  }));
}
if (wordsFile) writeFileSync(wordsFile, JSON.stringify(seen, null, 1));
await browser.close();
await server?.close();
rmSync(temp, { recursive: true, force: true });
if (failed) process.exit(1);
