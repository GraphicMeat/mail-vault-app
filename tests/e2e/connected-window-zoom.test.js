/**
 * Keyboard zoom of the window in front (src-tauri/src/zoom.rs): Cmd+= zooms
 * in, Cmd+- out, Cmd+0 returns to the size the window had before any zoom,
 * which is Settings > Appearance > Text size, not 100%. Every other window
 * keeps its own zoom. The reading pop-out (a bare file:// page with no app
 * script) opens at the text size and zooms the same way; its level is read
 * from the shell.
 *
 * Real keys: macOS System Events presses them, so they go through the View
 * menu's accelerators exactly as a person's would. Elsewhere WebDriver sends
 * Ctrl+key to the page (utils/zoomShortcut.js).
 *
 * The gauge: page zoom shrinks the CSS viewport, so zoom = the window's
 * logical inner width / innerWidth.
 */
import { execFileSync } from 'node:child_process';
import { waitForApp, waitForEmails } from './helpers.js';
import { openComposeFreshNative, settingsCall, testidPresent, closeComposeHard } from './composeHelpers.js';

const IS_MAC = process.platform === 'darwin';
const TEXT_SIZE = 1.25;

const appZoom = () => browser.executeAsync(async (done) => {
  try {
    const win = window.__TAURI__.window.getCurrentWindow();
    const size = await win.innerSize();
    done(size.width / (await win.scaleFactor()) / window.innerWidth);
  } catch (error) { done(`error: ${error?.message || error}`); }
});
// The reading pop-out runs no script (and tauri-wd cannot drive it): its zoom
// is read from the shell, which sets it (e2e_zoom_levels, WebDriver builds only).
// main and compose prove that a level the shell sets is the level drawn.
const shellLevels = () => browser.executeAsync((done) => {
  window.__TAURI__.core.invoke('e2e_zoom_levels').then(done, e => done({ error: String(e) }));
});
let popupLabel = null;
const popupLevel = async () => (await shellLevels())[popupLabel];
const closePopup = () => browser.executeAsync((label, done) => {
  const W = window.__TAURI__?.webviewWindow?.WebviewWindow;
  Promise.resolve(W?.getByLabel(label)).then(w => w?.close()).then(() => done(true), () => done(false));
}, popupLabel);

async function expectZoom(read, want, what) {
  let seen;
  const near = () => typeof seen === 'number' && Math.abs(seen - want) < 0.03;
  await browser.waitUntil(async () => { seen = await read(); return near(); }, { timeout: 10_000, interval: 150 }).catch(() => {});
  if (!near()) throw new Error(`${what}: zoom ${JSON.stringify(seen)}, want ${want}`);
}

// From inside the window that should take the key: it becomes the key window.
const focusThisWindow = () => browser.executeAsync((done) => {
  window.__TAURI__.window.getCurrentWindow().setFocus().then(() => done(true), e => done(String(e)));
});

// What the desktop looks like when the key cannot go to MailVault.
function desktopState() {
  const read = (script) => { try { return execFileSync('sh', ['-c', script], { encoding: 'utf8', timeout: 15_000 }).trim().replace(/\s*\n\s*/g, ' | '); } catch (e) { return `unreadable: ${e.message.slice(0, 80)}`; } };
  return `Front: ${read('lsappinfo front')}; visible: ${read('lsappinfo visibleProcessList')}; `
    + `screen locked: ${read('ioreg -n Root -d1 -a | grep -c CGSSessionScreenIsLocked || true')}; display: ${read("pmset -g log | grep -i 'display is turned' | tail -1")}`;
}

function press(key) {
  if (IS_MAC) {
    const tell = (script) => execFileSync('osascript', ['-e', `tell application "System Events" to ${script}`], { encoding: 'utf8', timeout: 15_000 }).trim();
    tell('set frontmost of first process whose name is "mailvault" to true');
    const front = tell('name of every process whose frontmost is true');
    if (!/mailvault/i.test(front)) throw new Error(`MailVault is not in front (${front || 'no app is'}): the key would go elsewhere. ${desktopState()}`);
    tell(`keystroke "${key}" using command down`);
    return browser.pause(300);
  }
  return browser.keys(['Control', key]);
}

describe('Keyboard zoom of the window in front', function () {
  this.timeout(180_000);
  let mainHandle;

  const closeOthers = async () => {
    for (const handle of await browser.getWindowHandles()) {
      if (handle === mainHandle) continue;
      await browser.switchToWindow(handle);
      await browser.closeWindow();
    }
    await browser.switchToWindow(mainHandle);
  };

  before(async () => {
    await waitForApp();
    await waitForEmails();
    mainHandle = await browser.getWindowHandle();
    await settingsCall('setTextScale', TEXT_SIZE);
    await expectZoom(appZoom, TEXT_SIZE, 'main at the text size');
  });

  afterEach(async () => {
    await closeOthers();
    if (popupLabel) { await closePopup(); popupLabel = null; }
    await focusThisWindow();
    await press('0');
  });

  after(async () => {
    await closeComposeHard().catch(() => {});
    await settingsCall('setComposeOpenMode', 'app');
    await settingsCall('setTextScale', 1);
  });

  it('zooms only the compose window in front, and Cmd+0 returns it to the text size', async () => {
    await settingsCall('setComposeOpenMode', 'window');
    const compose = await openComposeFreshNative(mainHandle);
    await browser.switchToWindow(compose);
    await browser.waitUntil(() => testidPresent('compose-subject'), { timeout: 15_000, timeoutMsg: 'compose window did not initialize' });
    await expectZoom(appZoom, TEXT_SIZE, 'compose opens at the text size');

    await focusThisWindow();
    await press('=');
    await expectZoom(appZoom, TEXT_SIZE * 1.1, 'compose after one zoom in');
    await press('=');
    await expectZoom(appZoom, TEXT_SIZE * 1.25, 'compose after two zoom ins');
    await press('-');
    await expectZoom(appZoom, TEXT_SIZE * 1.1, 'compose after a zoom out');

    await browser.switchToWindow(mainHandle);
    await expectZoom(appZoom, TEXT_SIZE, 'main untouched by the compose zoom');

    await browser.switchToWindow(compose);
    await focusThisWindow();
    await press('0');
    await expectZoom(appZoom, TEXT_SIZE, 'compose back at the text size on Cmd+0');
  });

  it('zooms only the main window when it is in front', async () => {
    await settingsCall('setComposeOpenMode', 'window');
    const compose = await openComposeFreshNative(mainHandle);
    // A new window comes to the front once it is up: only then does main take the key back.
    await browser.switchToWindow(compose);
    await browser.waitUntil(() => testidPresent('compose-subject'), { timeout: 15_000, timeoutMsg: 'compose window did not initialize' });
    await browser.switchToWindow(mainHandle);
    await focusThisWindow();
    await press('=');
    await expectZoom(appZoom, TEXT_SIZE * 1.1, 'main after one zoom in');
    await press('-');
    await press('-');
    await expectZoom(appZoom, TEXT_SIZE * 0.9, 'main after two zoom outs');

    await browser.switchToWindow(compose);
    await expectZoom(appZoom, TEXT_SIZE, 'compose untouched by the main zoom');

    await browser.switchToWindow(mainHandle);
    await focusThisWindow();
    await press('0');
    await expectZoom(appZoom, TEXT_SIZE, 'main back at the text size on Cmd+0');
  });

  it('opens an email in its own window at the text size, and zooms that window alone', async function () {
    // Its keys off macOS are WebView2's own (or none on Linux), not ours.
    if (!IS_MAC) this.skip();
    await browser.switchToWindow(mainHandle);
    // The command every Open in window ends in (EmailViewer, ThreadView); the
    // path from the row to it is unit-tested (EmailViewerOpenInWindow).
    const opened = await browser.executeAsync((done) => {
      window.__TAURI__.core.invoke('open_email_window', { html: '<!doctype html><p>Zoom me</p>', title: 'Zoom test' })
        .then(() => done(true), e => done(String(e)));
    });
    expect(opened).toBe(true);
    let popup;
    await browser.waitUntil(async () => {
      const levels = await shellLevels();
      popup = Object.keys(levels).find(label => label.startsWith('email-popup-'));
      return !!popup;
    }, { timeout: 20_000, interval: 250, timeoutMsg: 'Open in window did not open a reading window' });
    popupLabel = popup;
    await expectZoom(popupLevel, TEXT_SIZE, 'reading pop-out opens at the text size');

    // The window just opened is the key window.
    await press('=');
    await expectZoom(popupLevel, TEXT_SIZE * 1.1, 'reading pop-out after one zoom in');
    await expectZoom(appZoom, TEXT_SIZE, 'main untouched by the pop-out zoom');
    await press('0');
    await expectZoom(popupLevel, TEXT_SIZE, 'reading pop-out back at the text size on Cmd+0');
  });
});
