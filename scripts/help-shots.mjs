#!/usr/bin/env node
/**
 * Performs the steps of every help page on the computer and phone layouts of the shared UI (the preview
 * of prototypes/desktop, fictional mail) and photographs them. A step whose control is gone fails here.
 *   node scripts/help-shots.mjs [slug ...]          --check: perform only, write no pictures
 */
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { devices, loadHelp } from './build-help.mjs';

const check = process.argv.includes('--check');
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
const browser = await chromium.launch(!existsSync(chromium.executablePath()) && existsSync(cloud) ? { executablePath: cloud } : {});

async function perform(page, task, device, theme) {
  const tab = await browser.newPage({ viewport: device === 'phone' ? { width: 900, height: 960 } : { width: 1000, height: 694 }, deviceScaleFactor: 2, locale: 'en-US', timezoneId: 'Europe/Copenhagen', reducedMotion: 'reduce' });
  tab.setDefaultTimeout(30000);
  try {
    // A weekday morning, so every snooze choice is on offer and the pictures do not change by the hour.
    await tab.clock.setFixedTime(new Date('2027-01-06T10:24:00+01:00'));
    await tab.goto(`${url.replace(/\/?$/, '/')}mobile.html?${task.route}&theme=${theme}&device=${device === 'phone' ? 'iphone' : 'desktop'}`);
    const screen = tab.locator('iframe[title="MailVault"]');
    const app = tab.frameLocator('iframe[title="MailVault"]');
    await app.locator('#root').waitFor();
    for (const step of task.steps) for (const { selector, action, value } of step.do || []) {
      const control = app.locator(selector);
      if (action === 'fill' || action === 'press') await control[action](value);
      else await control[action]();
    }
    if (task.expect) await app.locator(task.expect).first().waitFor();
    if (check || !task.shot) return;
    await tab.waitForTimeout(900);
    for (const { selector, action } of task.shot.before || []) await app.locator(selector)[action]();
    await tab.waitForTimeout(300);
    for (const [i, { mark, markAt }] of task.steps.entries()) {
      if (!mark) continue;
      await app.locator(mark).first().evaluate((el, [n, where]) => {
        let box = el.getBoundingClientRect();
        if (where === 'text') { const words = document.createRange(); words.selectNodeContents(el); box = words.getBoundingClientRect(); }
        // Left of the control, on its corner when it starts at the edge, or in the empty middle of a row.
        const left = where === 'middle' || where === 'above' ? box.x + box.width / 2 - 12 : box.x > 34 ? box.x - 28 : box.x + 4;
        const top = where === 'above' ? box.y - 21 : box.y + Math.min(box.height, 60) / 2 - 12;
        const badge = document.createElement('div');
        badge.textContent = n;
        badge.style.cssText = `position:fixed;z-index:2147483647;left:${left}px;top:${top}px;width:24px;height:24px;border-radius:50%;background:#4f46df;color:#fff;font:650 13px/24px Inter,system-ui,sans-serif;text-align:center;box-shadow:0 0 0 2px #fff,0 2px 6px rgb(0 0 0/.35);pointer-events:none`;
        ([...document.querySelectorAll('dialog[open]')].pop() || document.body).append(badge);
      }, [i + 1, markAt]);
    }
    // The preview's own tools are not part of the app.
    await app.locator('body').evaluate(() => {
      for (const el of document.querySelectorAll('button')) if (el.textContent.trim() === 'Test center') el.parentElement.style.visibility = 'hidden';
    });
    const folder = `website/assets/help/${page.slug}`;
    mkdirSync(folder, { recursive: true });
    const raw = join(temp, `${page.slug}-${task.shot.id}-${device}-${theme}.png`);
    await screen.screenshot({ path: raw });
    const [x, y, w, h] = task.shot.clip || [];
    const size = device === 'computer' && w ? ['-crop', `${w * 2}x${h * 2}+${x * 2}+${y * 2}`, '+repage'] : ['-resize', device === 'phone' ? '786x' : '2000x'];
    execFileSync('convert', [raw, ...size, '-quality', '84', join(folder, `${task.shot.id}-${device}-${theme}.webp`)]);
  } finally {
    await tab.close();
  }
}

const jobs = loadHelp().pages.filter(p => !only.length || only.includes(p.slug))
  .flatMap(page => page.tasks.filter(t => t.route).flatMap(task => devices(task).flatMap(device => (check || !task.shot ? ['light'] : ['light', 'dark']).map(theme => [page, task, device, theme]))));
let failed = 0;
await Promise.all([1, 2, 3].map(async () => {
  for (let job; (job = jobs.shift());) {
    const [page, task, device, theme] = job;
    const name = `${page.slug} > ${task.title} (${device}, ${theme})`;
    try { await perform(...job); console.log('ok  ', name); } catch (error) { failed++; console.error('FAIL', name, error.message.split('\n').slice(0, 3).join(' ')); }
  }
}));
await browser.close();
await server?.close();
rmSync(temp, { recursive: true, force: true });
if (failed) process.exit(1);
