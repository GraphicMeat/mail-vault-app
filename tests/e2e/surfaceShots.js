/**
 * Screenshots of one surface in light and dark, as native window captures in SHOT_DIR
 * (`screencapture -l` of the live window). Best effort by design: a missed shot is
 * logged and never fails a spec. macOS only; elsewhere every call logs "skipped".
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { systemDark } from './helpers.js';
import { windowId } from '../../scripts/screenshots/capture.js';
import { raiseWindow } from '../../scripts/screenshots/window.js';

process.env.SHOTS_APP_BINARY ||= process.env.TAURI_APP_BINARY || resolve(process.cwd(), 'target/debug/mailvault');

const SHOT_DIR = process.env.MV_SURFACE_SHOTS_OUT || join(tmpdir(), 'mailvault-surfaces');
const note = (tag, v) => console.log(`[surface-shots] ${tag} ${JSON.stringify(v)}`);

/** The window the next capture will find: the biggest on screen, so the main window is sized up front. */
export const raise = (w = 1280, h = 900) => raiseWindow(w, h).catch((e) => String(e));

function windowShot(name) {
  if (process.platform !== 'darwin') { note('shot-skipped', { name, why: 'not macOS' }); return; }
  mkdirSync(SHOT_DIR, { recursive: true });
  const file = join(SHOT_DIR, `${name}.png`);
  execFileSync('screencapture', ['-x', '-o', '-t', 'png', '-l', windowId(), file]);
  note('shot', { name, file });
}

/**
 * The app theme and the mail theme, for one mode. The app follows the system's look
 * until a theme is picked, and none is here: picking one opens Settings, which would
 * close the surface being shot. The mail theme is the emailViewerTheme setting.
 */
const setMode = async (mode) => {
  await browser.execute((m) => window.__SETTINGS_STORE__.setState({ emailViewerTheme: m }), mode);
  expect(await systemDark(mode === 'dark')).toBe(null);
  await browser.waitUntil(() => browser.execute((m) => (document.documentElement.getAttribute('data-theme') || 'dark') === m, mode),
    { timeout: 5000, interval: 100, timeoutMsg: `the app did not switch to ${mode}` });
};

/** Light then dark for one on-screen surface. `ready()` resolves once it has repainted for the mode. */
export async function shootModes(name, ready) {
  let prev = null;
  try {
    prev = await browser.execute(() => ({
      emailViewerTheme: window.__SETTINGS_STORE__.getState().emailViewerTheme,
      chrome: document.documentElement.getAttribute('data-theme') || 'dark',
    }));
    for (const mode of ['light', 'dark']) {
      await setMode(mode);
      await browser.pause(500); // the body reloads a tick after the flip
      await ready();
      await browser.pause(900);
      windowShot(`${name}-${mode}`);
    }
  } catch (e) {
    note('shot-failed', { name, error: String(e?.message || e) });
  } finally {
    if (prev) {
      try {
        await setMode(prev.chrome);
        await browser.execute((t) => window.__SETTINGS_STORE__.setState({ emailViewerTheme: t }), prev.emailViewerTheme);
      } catch { /* app gone */ }
    }
  }
}
