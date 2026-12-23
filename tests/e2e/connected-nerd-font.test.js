/**
 * E2E: a Nerd Font is previewed, then chosen, through the real daemon.
 *
 * Unit tests mock the daemon and the browser has none. Only this run proves the
 * parts agree: GitHub serves the pinned files, a reply of several megabytes
 * passes the daemon's socket and the shell, and WebKit loads a whole TTF.
 *
 *   1. Preview downloads into `font-previews/`, draws under its own name, and
 *      installs nothing;
 *   2. choosing it moves that folder to `fonts/` with its licence, and the app's
 *      own text is drawn in it.
 *
 * Fonts land under the run's throwaway HOME. Every value an assertion reads is
 * logged as one `[nerdfont]` line: the job clone is deleted after the run.
 */

import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { appDataDir } from './mockImap.js';
import { waitForApp, waitForEmails, openSettings, closeSettings, clickSettingsNav } from './helpers.js';

const FAMILY = 'Hack Nerd Font';
const log = (tag, value) => console.log(`[nerdfont] ${tag} ${JSON.stringify(value)}`);

const rpc = (method, params = {}) => browser.executeAsync((m, p, done) => {
  window.__TAURI__.core.invoke('daemon_rpc', { method: m, params: p })
    .then(done).catch((e) => done({ __error: String((e && e.message) || e) }));
}, method, params);

const click = async (selector) => {
  await browser.waitUntil(() => browser.execute((s) => {
    const el = [...document.querySelectorAll(s)].find((e) => e.offsetHeight > 0);
    el?.click();
    return !!el;
  }, selector), { timeout: 20_000, interval: 300, timeoutMsg: `nothing to click: ${selector}` });
};
const clickText = async (text) => {
  await browser.waitUntil(() => browser.execute((wanted) => {
    const el = [...document.querySelectorAll('button, [role="tab"]')].find((e) => e.offsetHeight > 0 && e.innerText.trim() === wanted);
    el?.click();
    return !!el;
  }, text), { timeout: 20_000, interval: 300, timeoutMsg: `no button "${text}"` });
};

const faces = (family) => browser.execute((fam) => {
  const found = [];
  document.fonts.forEach((f) => {
    if (f.family.replace(/^["']|["']$/g, '') === fam) found.push({ weight: f.weight, status: f.status });
  });
  return found;
}, family);

const onDisk = (folder) => {
  const root = join(appDataDir(browser.testDataDir), folder);
  return existsSync(root)
    ? Object.fromEntries(readdirSync(root).filter((n) => !n.startsWith('.')).map((n) => [n, readdirSync(join(root, n)).sort()]))
    : {};
};

describe('A Nerd Font is previewed and chosen, through the daemon', function () {
  this.timeout(300_000);
  let prior = null;

  before(async function () {
    await waitForApp();
    await waitForEmails();
    prior = await browser.execute(() => window.__SETTINGS_STORE__.getState().appFont);
    await browser.execute(() => window.__SETTINGS_STORE__.setState({ settingsAdvanced: true }));
    await openSettings();
    expect(await clickSettingsNav('Appearance')).toBe(true);
    expect(await clickSettingsNav('Text')).toBe(true);
    await clickText('More fonts…');
    await clickText('Nerd Fonts');
  });

  after(async function () {
    try {
      await browser.execute((font) => window.__SETTINGS_STORE__.getState().setAppFont(font), prior);
      await closeSettings();
    } catch { /* app already gone */ }
  });

  it('previews without installing', async function () {
    await click(`[aria-label="Preview ${FAMILY}"]`);
    let loaded = [];
    try {
      await browser.waitUntil(async () => {
        loaded = await faces(`${FAMILY} preview`);
        return loaded.length === 2 && loaded.every((f) => f.status === 'loaded');
      }, { timeout: 90_000, interval: 500 });
    } finally {
      log('preview', { loaded, list: await rpc('fonts.list'), fonts: onDisk('fonts'), previews: onDisk('font-previews') });
    }
    const list = await rpc('fonts.list');
    expect(list.previews).toContain(FAMILY);
    expect(list.fonts.map((f) => f.family)).not.toContain(FAMILY);
    expect(Object.keys(onDisk('font-previews')).length).toBe(1);
  });

  it('chooses it: the preview moves to the fonts and the app is drawn in it', async function () {
    await click(`[data-testid="nerd-font-${FAMILY}"] button`);
    let loaded = [];
    try {
      await browser.waitUntil(async () => {
        loaded = await faces(FAMILY);
        return loaded.length === 2 && loaded.every((f) => f.status === 'loaded');
      }, { timeout: 90_000, interval: 500 });
    } finally {
      log('chosen', { loaded, fonts: onDisk('fonts'), previews: onDisk('font-previews') });
    }
    const app = await browser.execute(() => ({
      id: window.__SETTINGS_STORE__.getState().appFont,
      drawn: getComputedStyle(document.documentElement).getPropertyValue('--app-font'),
    }));
    log('app font', app);
    expect(app.id).toBe(`nerd:${FAMILY}`);
    expect(app.drawn).toContain(FAMILY);
    expect(Object.values(onDisk('fonts')).some((files) => files.includes('LICENSE.txt'))).toBe(true);
    expect(onDisk('font-previews')).toEqual({});
  });
});
