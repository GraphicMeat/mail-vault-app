/**
 * Drives the app through every screen the README and the website show, and
 * captures the native window at each stop.
 *
 *   scripts/screenshots/prepare-build.sh
 *   cargo build -p mailvault --features webdriver
 *   npx wdio run wdio.screenshots.conf.js
 *
 * Two rules earned the hard way:
 *
 *   1. Every shot asserts the screen it is about to photograph. `screencapture`
 *      will happily write a stale frame of an occluded window, so "the file was
 *      written" proves nothing — the state line and the assertion do.
 *   2. A shot that cannot reach its state is SKIPPED and logged, never faked.
 */

import { join } from 'node:path';
import { waitForApp, waitForEmails, openSettings, closeSettings, pressKey } from '../../tests/e2e/helpers.js';
import { setField, typeInBody, pressInBody, clickButtonText } from '../../tests/e2e/composeHelpers.js';
import { capture, pngSize, detailCropBox, cropDetail, OUT_DIR, THEME_SUFFIX, activateAppWindow } from './capture.js';
import { raiseWindow } from './window.js';
import { demoScenarios, groupScenarios } from './demoData.js';
import { makeLabels } from './labels.js';
import { appCode } from './locales.js';

// One env var picks the language, the mailbox and the output directory.
const LOCALE_DIR = process.env.SHOTS_LOCALE || 'en';
const APP_LOCALE = appCode(LOCALE_DIR);

/**
 * Every UI string this file clicks or asserts on comes from the app's own
 * catalog. Hardcoded English breaks the moment the chrome is German — and
 * breaks silently, because a finder that matches nothing leaves the previous
 * screen up and the shot is taken anyway.
 */
const L = makeLabels(APP_LOCALE);
const { MARKERS, SCHEDULED_REPLY } = demoScenarios(APP_LOCALE);

// SHOTS_GROUPS=1 runs the account-groups set instead of the main one, against
// its own seven-account mailbox (demoData.js `groupScenarios`, seeded by
// wdio.screenshots.conf.js). The two sets share this file's plumbing, not data.
const GROUPS = process.env.SHOTS_GROUPS === '1';
const { GROUPS: GROUP_DEFS, GROUP_MARKERS, GROUP_ACCOUNTS } = groupScenarios(APP_LOCALE);

// The chat view groups by topic, and the topic row shows the thread subject.
// `Rack & Rind` is a brand and identical in every locale, so it is the one
// stable needle in a subject whose other words all move.
const THREAD_NEEDLE = 'Rack & Rind';

/**
 * The longest literal run of a format string — the part that is on screen
 * verbatim, whatever the placeholder interpolates to.
 *
 * Deleting the placeholders and keeping the rest only works when they sit at
 * the edges. Chinese puts this one in the middle:
 * `已选择 {{selectedCount}} 封邮件` collapses to `已选择  封邮件`, with a double
 * space where the number belongs — a string the DOM can never contain.
 */
const literalRun = (key) => L(key)
  .split(/\{\{.*?\}\}/)
  .map((part) => part.trim())
  .filter(Boolean)
  .sort((a, b) => b.length - a.length)[0];

const SELECTED_COUNT = literalRun('bulk.ops.emailsSelected');

/** The phase words the bulk progress bubble shows while it is still working. */
const IN_FLIGHT = [
  L('bulk.progress.downloading'),
  L('bulk.progress.verifying'),
  L('bulk.progress.deleting'),
  L('bulk.progress.removingVault'),
];


const SETTLE = 900;

/**
 * Close-up crops for the marketing feature pages: shot name -> one detail, or
 * an array of details when a single screen yields two (`suffix` then tells
 * them apart in the filename). `selector` is read against the live DOM right
 * after the full-window shot; `pad` is CSS px of context kept on every side.
 *
 * These reuse selectors the app already ships (data-testid, or a stable class
 * like `.mail-dialog` / `.thread-reader`) — nothing here required adding a
 * hook to src/. A selector that matches nothing, or an element with no
 * on-screen rect, SKIPS that one crop and logs why; it never fakes one.
 */
const GROUPS_SIDEBAR_DETAIL = {
  selector: 'groups sidebar',
  union: ['.mail-sidebar .sidebar-compose', '.mail-sidebar .sidebar-account-row', '[data-testid="folder-tabs"]'],
  pad: 12,
};

const DETAILS = {
  'link-safety-modal': { selector: '.mail-dialog', pad: 16 },
  'safety-reply-to-modal': { selector: '.mail-dialog', pad: 16 },
  'safety-sender-impersonation': { selector: '.mail-dialog', pad: 16 },
  // `vault-path` renders inside BackupConfig's <MailStorageLocation>, on the
  // Backup tab — NOT the Storage tab, despite the name (StorageSettings.jsx
  // holds cleanup rules, not a location display). The `settings-backup` step
  // now clicks explicitly into that "Backup Settings" sub-tab (see below) —
  // without that click this selector matched nothing, because the sub-tab
  // that opens BY DEFAULT is "Backup" (BackupRestore.jsx, export/import ZIP),
  // which has no vault-path at all.
  'settings-backup': { selector: '[data-testid="vault-path"]', pad: 20 },
  // Manual backup ("Back up now" + live progress) lives in BackupAccountCard,
  // rendered from the Backup tab's "Backup Schedule" sub-tab — NOT from
  // BackupConfig.jsx as an earlier pass of this table assumed. That sub-tab is
  // what `settings-backup-schedule` already opens.
  'settings-backup-schedule': { selector: '[data-testid="backup-now-controls"]', pad: 16 },
  // The parent block, not just the button grid: `backup-hours-picker` only
  // wraps the 24 hour buttons, and the hint text below it is a sibling — a
  // crop of the picker alone cut that hint off at the bottom.
  'premium-backup-hours': { selector: '[data-testid="backup-hours-section"]', pad: 16 },
  // BackupVerificationTree's coverage percentages are computed live against
  // the mock server + local vault at capture time (see the step's own
  // comment) — this crops whichever state that happens to be in.
  'premium-backup-health': { selector: '[data-testid="backup-verification-tree"]', pad: 16 },
  'premium-tracker-blocking': { selector: '[data-testid="settings-tracker-blocking"]', pad: 16 },
  'premium-auto-cleanup': { selector: '[data-testid="settings-auto-cleanup"]', pad: 16 },
  'premium-cleanup': { selector: '[data-testid="cleanup-summary"]', pad: 16 },
  'chat-view-thread': { selector: '[data-testid="chat-view"]', pad: 16 },
  'thread-view': [
    { selector: '.thread-reader', pad: 16 },
    // Ana Brandt is a normal contact, the most likely of the demo senders to
    // show the green "verified" badge rather than a warning/danger one.
    { selector: '*:has(> [data-testid="sender-verification"])', pad: 20, suffix: 'sender-verification' },
  ],
  'explorer-sender': { selector: '[data-testid="explorer-view"]', pad: 16 },
  'shortcuts-modal': { selector: '[data-testid="shortcuts-modal"]', pad: 16 },
  'search-results': { selector: '#mail-search-panel', pad: 16 },
  'insights-map': { selector: '[data-testid="insights-page"]', pad: 16 },
  'settings-layout': { selector: '[data-testid="appearance-layout-section"]', pad: 16 },
  'unified-inbox': { selector: '[data-testid="email-list-header"]', pad: 16 },
  'premium-scheduled-send': { selector: '[data-testid="compose-schedule-panel"]', pad: 16 },
  'settings-templates': { selector: '[data-testid="settings-templates"]', pad: 16 },
  'settings-auto-tags': { selector: '[data-testid="settings-auto-tags"]', pad: 16 },
  'settings-views': { selector: '[data-testid="views-list"]', pad: 16 },
  'tags': { selector: '.local-mail-labels', pad: 12 },
  'custom-fields': { selector: '.field-strip', pad: 16 },
  'sender-verified': { selector: '[data-testid="sender-auth-popover"]', pad: 16 },
  'backup-now-progress': { selector: '[data-testid="backup-account-card"]', pad: 16 },
  'backup-now-done': { selector: '[data-testid="backup-account-card"]', pad: 16 },
  'sidebar-views': { selector: '.sidebar-views-section', pad: 12 },
  'archive-delete-choose': { selector: '.mail-dialog', pad: 16 },
  'archive-delete-confirm': { selector: '.mail-dialog', pad: 16 },
  'old-mail-reply': { selector: '[data-testid="compose-modal"]', pad: 16 },
  'designer-view-editor': { selector: '[data-testid="designer-sender-field"]', pad: 16 },
  'designer-hide-picker': { selector: '[data-testid="hide-view-mail-modal"]', pad: 16 },
  // Account groups (SHOTS_GROUPS=1): the sidebar is the subject of most of
  // them, and at article width a full-window shot shrinks it past reading.
  // The new-install sidebar is short (no shortcuts, folders as tabs over the
  // list), so the close-up is the box around Compose, every visible account
  // and group row, and the folder tabs: not the whole, mostly empty, column.
  'groups-sidebar-folded': GROUPS_SIDEBAR_DETAIL,
  'groups-sidebar-open': GROUPS_SIDEBAR_DETAIL,
  'groups-inbox': GROUPS_SIDEBAR_DETAIL,
  'groups-all-inboxes': GROUPS_SIDEBAR_DETAIL,
  'groups-settings': { selector: '.groups-settings', pad: 16, clip: '[data-testid="settings-content"]' },
  'groups-account-picker': [
    { selector: '[data-testid="compose-modal"]', pad: 16 },
    { selector: '.email-selector-panel', pad: 12, suffix: 'list' },
  ],
};

// SHOTS_ONLY=email-list-view,thread-view narrows a run while iterating.
const ONLY = (process.env.SHOTS_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);

// ── DOM helpers ─────────────────────────────────────────────────────────────

const clickByTitle = (title) => browser.execute((t) => {
  for (const el of document.querySelectorAll(`[title="${t}"]`)) {
    if (el.offsetHeight > 0) { el.click(); return true; }
  }
  return false;
}, title);

const clickByText = (text, sel = 'button') => browser.execute((t, s) => {
  for (const el of document.querySelectorAll(s)) {
    if (el.offsetHeight > 0 && (el.textContent || '').trim().startsWith(t)) {
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      el.click();
      return true;
    }
  }
  return false;
}, text, sel);

const clickTestId = (id) => browser.execute((t) => {
  const el = document.querySelector(`[data-testid="${t}"]`);
  if (!el || el.offsetHeight === 0 || el.disabled) return false;
  el.click();
  return true;
}, id);

/** Set a visible, React-controlled input/textarea by its aria-label. */
const setByAriaLabel = (label, value) => browser.execute((l, v) => {
  const el = [...document.querySelectorAll('input, textarea')]
    .find((e) => e.getAttribute('aria-label') === l && e.offsetHeight > 0);
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}, label, value);

/** Click a visible, enabled element by its aria-label (default: any button). */
const clickByAriaLabel = (label, sel = 'button') => browser.execute((l, s) => {
  const el = [...document.querySelectorAll(s)]
    .find((e) => e.getAttribute('aria-label') === l && e.offsetHeight > 0 && !e.disabled);
  if (!el) return false;
  el.click();
  return true;
}, label, sel);

/**
 * Close whatever `.mail-dialog` is open, by its own X button, and wait for it
 * to be gone — instead of trusting Escape (unreliable under tauri-wd — see
 * composeHelpers.js's own note on Escape and the webview) or `resetToInbox`'s
 * generic sweep (it matches a `title` attribute, which `ui/Dialog.jsx`'s close
 * button does not carry — only `aria-label`). Left open, one of these dialogs
 * rides into every later shot until something else happens to clear it.
 *
 * `label` is the dialog's own close-button aria-label — `common.close` for
 * most (`ui/Dialog.jsx`'s default), `common.cancel` for `LinkSafetyModal`
 * (passes `closeLabel={t('common.cancel')}`).
 *
 * Called BETWEEN `step()`s, not inside one — so it must never throw: when
 * `SHOTS_ONLY` skips the step that would have opened this dialog (or that
 * step itself failed before opening it), there is nothing here to close, and
 * an uncaught error at this level would abort the whole run rather than just
 * this one shot. A no-op when no `.mail-dialog` is on screen; a failed close
 * is logged like a SKIPPED shot, never rethrown.
 */
async function closeMailDialog(label) {
  try {
    if (!(await browser.execute(() => !!document.querySelector('.mail-dialog')))) return;
    if (!(await clickByAriaLabel(label, '.mail-dialog button'))) {
      throw new Error(`.mail-dialog close button (aria-label "${label}") not found`);
    }
    await browser.waitUntil(() => browser.execute(() => !document.querySelector('.mail-dialog')),
      { timeout: 5000, interval: 200, timeoutMsg: '.mail-dialog did not close' });
  } catch (e) {
    console.error(`[cleanup] SKIPPED closing .mail-dialog: ${e.message}`);
  }
}

/**
 * A `<select>` driven the way React can hear it. WebDriver's own select
 * interaction sets `value` on the element, which React's onChange never sees —
 * the control shows the new option and the app keeps the old state, which is a
 * screenshot of a lie rather than an error.
 */
const setSelect = (testId, value) => browser.execute((id, v) => {
  const el = document.querySelector(`[data-testid="${id}"]`);
  if (!el || el.offsetHeight === 0) return false;
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}, testId, value);

const clickRowMaybe = (needle) => browser.execute((n) => {
  for (const row of document.querySelectorAll('[data-testid="email-row"], [data-testid="sender-row"]')) {
    if ((row.innerText || '').includes(n)) {
      row.scrollIntoView({ behavior: 'instant', block: 'center' });
      row.click();
      return true;
    }
  }
  return false;
}, needle);

async function clickRow(needle) {
  if (!(await clickRowMaybe(needle))) throw new Error(`no row matching "${needle}"`);
  await browser.pause(600);
}

/**
 * Everything a shot might need to assert, in one round trip.
 *
 * The callback runs in the PAGE, so every translated string it needs has to
 * arrive as an argument — `L` lives in this process and referencing it inside
 * the body fails with "Can't find variable: L", ten seconds at a time, until
 * the whole run times out.
 */
const probe = () => browser.execute((selectEmailRead, chronological) => {
  const vis = (sel) => {
    const el = document.querySelector(sel);
    return !!el && el.offsetHeight > 0;
  };
  const text = document.body.innerText || '';
  return {
    // What the run actually photographed. The theme lives in its own persisted
    // store, so a seed that misses it produces a whole set in the wrong colours
    // and nothing in the log says so.
    theme: document.documentElement.getAttribute('data-theme') || '',
    palette: document.documentElement.getAttribute('data-palette') || '',
    settings: vis('[data-testid="settings-page"]'),
    // Which Settings tab is open, in no language at all — the labels moved
    // when Settings was redesigned and text finders moved with them.
    settingsPage: document.querySelector('[data-testid="settings-content"]')?.dataset.page || '',
    listTitle: (document.querySelector('[data-testid="mailbox-title"]')?.textContent || '').trim(),
    snapshotRows: document.querySelectorAll('[data-testid="settings-content"][data-page="time-capsule"] div[role="button"]').length,
    // The failure message truncates `text`, and the sidebar eats the whole
    // budget before the settings panel starts. Carry the panel's own words.
    // Cut by code point, not UTF-16 unit: a cut through an emoji (a group's
    // icon) leaves a lone surrogate, the webdriver plugin's IPC drops that
    // result without a word, and the execute times out on every retry (ko Groups page).
    settingsText: Array.from((document.querySelector('[data-testid="settings-content"]')?.innerText || '')
      .replace(/\s+/g, ' ')).slice(0, 260).join(''),
    searchInput: !!document.querySelector('[data-testid="mail-search-input"]'),
    chat: vis('[data-testid="chat-view"]'),
    compose: vis('[data-testid="compose-modal"]'),
    // Compose's schedule panel: `data-value` is each picker's own state, and
    // `scheduleLocked` means the Premium gate is up instead (a seed that missed).
    scheduleTz: document.querySelector('[data-testid="compose-schedule-tz"]')?.dataset.value || '',
    scheduleTime: document.querySelector('[data-testid="compose-schedule-time"]')?.dataset.value || '',
    scheduleNote: vis('[data-testid="compose-schedule-tz-note"]'),
    scheduleSends: vis('[data-testid="compose-schedule-sends"]'),
    scheduleLocked: !!document.querySelector('[data-testid="compose-schedule-locked"]'),
    migrationToast: vis('[data-testid="migration-toast"]'),
    undoToast: vis('[data-testid="undo-send-toast"]'),
    mailDialog: vis('.mail-dialog'),
    focusDialog: vis('[data-testid="focus-dialog"]'),
    shortcuts: vis('[data-testid="shortcuts-modal"]'),
    insights: vis('[data-testid="sender-insights-panel"]'),
    // The Insights workspace, not the per-sender panel above it: two different
    // features whose names collide. `data-status` is the store's own state, so
    // a shot never has to guess whether the snapshot finished.
    insightsPage: document.querySelector('[data-testid="insights-page"]')?.dataset.status || '',
    insightsTab: document.querySelector('[role="tab"][aria-selected="true"]')?.dataset.testid || '',
    explorer: document.querySelector('[data-testid="explorer-view"]')?.dataset.grouping || '',
    explorerGroups: document.querySelectorAll('[data-testid="explorer-group-row"]').length,
    threadHeaders: document.querySelectorAll('[data-testid="thread-email-header"]').length,
    rows: document.querySelectorAll('[data-testid="email-row"]').length,
    senderRows: document.querySelectorAll('[data-testid="sender-group-row"]').length,
    grouped: !!document.querySelector(`button[title="${chronological}"]`),
    // "Start Archive" appears in no catalog, so its text cannot be asserted in
    // any language but English. The testid can.
    bulkConfirm: !!document.querySelector('[data-testid="bulk-step2-confirm"]'),
    viewerEmpty: text.includes(selectEmailRead),
    iframes: document.querySelectorAll('iframe').length,
    // Full text, not a slice: assertions match against content far below the
    // fold (an attachment chip, a settings heading). Truncation happens where
    // it belongs — in the log line and the failure message.
    text: text.replace(/\s+/g, ' '),
  };
}, L('viewer.selectEmailRead'), L('list.switchChronologicalView'));

/** Wait until `pred(state)` holds, or fail the shot with what was on screen. */
async function expectState(pred, description, timeout = 12000) {
  let last = {};
  try {
    await browser.waitUntil(async () => {
      last = await probe();
      return pred(last);
    }, { timeout, interval: 400 });
  } catch {
    throw new Error(`${description} — saw ${JSON.stringify({ ...last, text: (last.text || '').slice(0, 200) })}`);
  }
}

const hasText = (needle) => (s) => s.text.includes(needle);

// ── Shot plumbing ───────────────────────────────────────────────────────────

async function shot(name, settle = SETTLE) {
  // SHOTS_RAISE_EACH=1: a neighbouring job on the runner (a Simulator) can
  // push the window off screen mid-run; raise it again before every capture.
  if (process.env.SHOTS_RAISE_EACH === '1') {
    try { activateAppWindow(); } catch (e) { console.error(`[shots] activate failed: ${e.message}`); }
    await raiseWindow();
  }
  await browser.pause(settle);
  // SHOTS_REJECT_OFFLINE=1: a runner that lost its network paints the offline banner and a
  // "No internet" line under each account. That is not the feature; skip the shot.
  if (process.env.SHOTS_REJECT_OFFLINE === '1') {
    const offline = await browser.execute((noInternet) => {
      return !!document.querySelector('[data-testid="offline-banner"]') || document.body.innerText.includes(noInternet);
    }, L('sidebar.noInternet'));
    if (offline) throw new Error('the app shows its offline state');
  }
  const state = await probe();
  console.log(`[state] ${name}`, JSON.stringify({ ...state, text: state.text.slice(0, 120) }));
  // Clicking through the sidebar/list leaves a focus ring on whatever was
  // clicked last, and it rides along into the capture. Guarded: some shots
  // deliberately show a focused field with a caret (compose, search).
  await browser.execute(() => {
    const el = document.activeElement;
    if (el && el !== document.body && !/^(INPUT|TEXTAREA)$/.test(el.tagName) && !el.isContentEditable) el.blur();
  });
  // The blur above lands in the DOM before this returns, but WebKit repaints on
  // its next frame: a capture taken immediately still shows the ring a dialog's
  // auto-focused close button was wearing.
  await browser.pause(150);
  const fullPath = capture(name);
  const details = DETAILS[name];
  if (details) {
    for (const detail of Array.isArray(details) ? details : [details]) {
      // A failed crop must not read as a failed shot: the full capture above is already on disk.
      try { await captureDetail(name, fullPath, detail); } catch (e) { console.error(`[detail] SKIPPED ${name}: ${e.message}`); }
    }
  }
}

/**
 * One close-up crop of `fullPath`, the full-window capture `shot()` just took.
 * Reads the element's rect and the live viewport in one round trip — both are
 * needed by `detailCropBox`, and a rect read a beat after a resize would be
 * stale. Never throws: a missing selector or an off-screen element is a
 * logged skip, same policy as `step()` for the shot itself.
 */
async function captureDetail(name, fullPath, { selector, pad = 0, suffix, clip, union }) {
  const label = `${name}${suffix ? `/${suffix}` : ''}`;
  // `union` (an array of selectors) crops to the box around every visible
  // match of all of them, e.g. the sidebar's Compose and group rows plus the
  // folder tabs over the list: one picture of what a short sidebar holds,
  // without the empty column below it. `selector` is then only a label.
  // `clip` names a scroll container: the padded rect is cut to its visible
  // box, so an element taller than its scroller does not drag whatever sits
  // below the scroller (a status bar, the window edge) into the crop.
  const found = await browser.execute((sel, clipSel, padding, unionSels) => {
    let r;
    if (unionSels) {
      const rects = unionSels.flatMap((u) => [...document.querySelectorAll(u)])
        .filter((e) => e.offsetHeight > 0).map((e) => e.getBoundingClientRect());
      if (!rects.length) return null;
      const left = Math.min(...rects.map((q) => q.left)); const top = Math.min(...rects.map((q) => q.top));
      const right = Math.max(...rects.map((q) => q.right)); let bottom = Math.max(...rects.map((q) => q.bottom));
      // The box reaches into the message list: end it on a row boundary, not
      // through the middle of whichever row it happens to cross.
      const cut = [...document.querySelectorAll('[data-testid="email-row"]')].map((e) => e.getBoundingClientRect())
        .find((q) => q.top < bottom && q.bottom > bottom && q.left < right && q.right > left);
      if (cut) bottom = cut.bottom - padding; // the padding below is then the row's own edge
      r = { x: left, y: top, width: right - left, height: bottom - top, right, bottom };
    } else {
      const el = document.querySelector(sel);
      if (!el) return null;
      r = el.getBoundingClientRect();
    }
    if (r.width <= 0 || r.height <= 0) return null;
    let x0 = r.x - padding; let y0 = r.y - padding;
    let x1 = r.right + padding; let y1 = r.bottom + padding;
    const c = clipSel ? document.querySelector(clipSel)?.getBoundingClientRect() : null;
    if (c) { x0 = Math.max(x0, c.x); y0 = Math.max(y0, c.y); x1 = Math.min(x1, c.right); y1 = Math.min(y1, c.bottom); }
    return {
      rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
      viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight, devicePixelRatio: window.devicePixelRatio },
    };
  }, selector, clip || null, pad, union || null);
  if (!found) {
    console.error(`[detail] SKIPPED ${label}: selector "${selector}" matched nothing on-screen`);
    return;
  }
  const image = pngSize(fullPath);
  // The page side has already applied `pad` (and `clip`).
  const box = detailCropBox(found.rect, found.viewport, image, 0);
  if (!box) {
    console.error(`[detail] SKIPPED ${label}: "${selector}" rect has no overlap with the capture`);
    return;
  }
  const out = join(OUT_DIR, `${name}-detail${suffix ? `-${suffix}` : ''}${THEME_SUFFIX}.png`);
  cropDetail(fullPath, out, box);
  console.log(`[detail] ${out}`);
}

async function step(name, fn, settle) {
  if (ONLY.length && !ONLY.includes(name)) return;
  try {
    await fn();
    await shot(name, settle);
  } catch (e) {
    console.error(`[shot] SKIPPED ${name}: ${e.message}`);
  }
}

// ── App-state helpers ───────────────────────────────────────────────────────

/**
 * Settings → Appearance. Appearance used to be a panel inside General and is
 * now a top-level tab with its own sub-tabs (colors / layout / reading /
 * date-time), so the old two-click path silently landed on General and every
 * option lookup below it failed.
 *
 * `section` is a sub-tab id, asserted through `data-page` rather than a label:
 * the tab strip is translated and the ids are not.
 */
async function openAppearance(section = 'colors') {
  await openSettings();
  await browser.pause(500);
  if (!(await clickByText(L('settings.appearance.appearance')))) {
    throw new Error('Appearance tab not found in Settings');
  }
  await browser.pause(500);
  if (section !== 'colors') {
    if (!(await clickByText(L(`settings.appearance.section.${section}`)))) {
      throw new Error(`appearance section not found: ${section}`);
    }
    await browser.pause(400);
  }
}

/**
 * Appearance is a persisted setting, so a shot can set it at the store instead
 * of clicking a Settings page whose tabs and labels have already moved once.
 * The store's own setter runs first when there is one — some of them do more
 * than assign.
 */
async function setSetting(key, value) {
  const ok = await browser.execute((k, v) => {
    const store = window.__SETTINGS_STORE__;
    if (!store) return false;
    const state = store.getState();
    const setter = `set${k.charAt(0).toUpperCase()}${k.slice(1)}`;
    if (typeof state[setter] === 'function') state[setter](v);
    else store.setState({ [k]: v });
    return true;
  }, key, value);
  if (!ok) throw new Error(`__SETTINGS_STORE__ missing — is this a VITE_E2E build? (${key})`);
  await browser.pause(600);
}

/**
 * Both highlighting shots are about row GROUNDS, so the list must not read as
 * mid-scroll: clicking a row part way down leaves a half-row clipped under the
 * header. (The migration toast in the corner stays: `wdio.screenshots.conf.js`
 * seeds a job "already in flight" on purpose, so every shot in a run but
 * premium-scheduled-send carries it.)
 */
async function settleListForHighlightShot() {
  await browser.execute(() => {
    // The list has no testid of its own: walk up from a row to the first
    // ancestor that actually scrolls. Snap to the row grid rather than to the
    // top - scrolling to 0 puts the open message's conversation below the fold,
    // and the conversation IS what the second shot is about.
    const row = document.querySelector('[data-testid="email-row"]');
    let el = row?.parentElement;
    while (el && el.scrollHeight <= el.clientHeight + 4) el = el.parentElement;
    if (!el || !row) return;
    const h = row.getBoundingClientRect().height || 56;
    el.scrollTo({ top: Math.round(el.scrollTop / h) * h });
  });
  await browser.pause(500);
}

/**
 * The select-messages control opens the bulk operations modal. It used to be
 * the only button in `email-list-header`; it now lives in the toolbar below,
 * and "the first button in the header" is the search toggle — which opened
 * search and cost three shots in a row before anything said so.
 */
const openBulkModal = (label) => browser.execute((selectMessages) => {
  const btn = document.querySelector(`.mail-list-toolbar button[aria-label="${selectMessages}"]`)
    || document.querySelector(`button[aria-label="${selectMessages}"]`);
  if (!btn || btn.offsetHeight === 0) return false;
  btn.click();
  return true;
}, label);

/**
 * Back to a clean inbox: no modal, no popover, no staged compose, no selection.
 * Leftovers from the previous shot are the second most common way to ship a
 * wrong screenshot (the first is an occluded window).
 */
async function resetToInbox() {
  // Compose closes through its own Close button — Escape only minimises it into
  // the outbox tray, where it kept photobombing the next four shots.
  await browser.execute((close) => {
    document.querySelector(`[data-testid="compose-modal"] button[title="${close}"]`)?.click();
  }, L('common.close'));
  await browser.pause(500);
  await browser.execute((label) => {
    for (const b of document.querySelectorAll('button')) {
      if (b.offsetHeight > 0 && (b.textContent || '').trim().toLowerCase() === label.toLowerCase()) b.click();
    }
  }, L('common.discard'));
  await browser.pause(400);
  await browser.execute((cancel, clear, close) => {
    // Any open modal keeps its own X; leaving one up photobombs later shots.
    for (const b of document.querySelectorAll('button')) {
      if (b.offsetHeight === 0) continue;
      const text = (b.textContent || '').trim();
      const title = (b.getAttribute('title') || '').toLowerCase();
      if (text === cancel || title === close.toLowerCase() || /^(close|dismiss)$/.test(title)) b.click();
    }
    // Search: clear the query, then collapse the bar.
    for (const b of document.querySelectorAll('button')) {
      if (b.offsetHeight > 0 && (b.textContent || '').trim() === clear) b.click();
    }
    // The insights panel is a toggle: it only closes by clicking the same
    // control again, and it stayed open across four shots when it did not.
    const panel = document.querySelector('[data-testid="sender-insights-panel"]');
    if (panel && panel.offsetHeight > 0) document.querySelector('[data-testid="sender-insights-toggle"]')?.click();
    document.body.click(); // popovers and dropdowns close on an outside click
  }, L('common.cancel'), L('common.clear'), L('common.close'));
  await browser.pause(400);
  // A search that actually RAN leaves the list filtered to its results, and
  // every row finder below it then fails with "no row matching …". Nothing here
  // used to clear it because the search step had been silently failing; the
  // header's own control is labelled `list.clearSearch`, not `common.clear`.
  await browser.execute(() => {
    const store = window.__SEARCH_STORE__;
    if (store && typeof store.getState().clearSearch === 'function') store.getState().clearSearch();
    const search = document.querySelector('[data-testid="mail-search-input"]');
    if (search && search.offsetHeight > 0) document.querySelector('[data-testid="mail-search-toggle"]')?.click();
  });
  await pressKey('Escape');
  await browser.pause(400);
  await browser.execute((clearSel, cancel) => {
    for (const b of document.querySelectorAll('button')) {
      const t = (b.textContent || '').trim().toLowerCase();
      if (b.offsetHeight > 0 && (t === clearSel.toLowerCase() || t === cancel.toLowerCase())) b.click();
    }
  }, L('selection.clearSelection'), L('common.cancel'));
  await browser.pause(500);
}

/**
 * Back to the work account's own INBOX.
 *
 * `resetToInbox` clears modals and selection, not navigation: `unified-inbox`
 * leaves the run in All Inboxes across three accounts and nothing switches
 * back. The rows the shots below click live in ONE mailbox, so the account and
 * the folder have to be named, not assumed. `aria-label` carries the address
 * whatever the sidebar density hides, and folder rows carry an untranslated
 * `data-path`.
 */
async function openWorkInbox() {
  // The sidebar is behind the Settings page, and `resetToInbox` does not close
  // it — the premium block before this leaves Settings open, so the account
  // button this clicks was not on screen at all.
  await closeSettings();
  await browser.pause(500);
  const email = browser.demoAccounts[0].email;
  await browser.execute((mail) => {
    document.querySelector(`.sidebar-account-open[aria-label*="${mail}"]`)?.click();
  }, email);
  await browser.pause(900);
  await browser.execute(() => {
    document.querySelector('[data-testid="folder-row"][data-path="INBOX"]')?.click();
  });
  await browser.pause(900);
}

describe('MailVault marketing screenshots', function () {
  this.timeout(Number(process.env.SHOTS_TIMEOUT_MS) || 600000);

  before(async function () {
    await waitForApp();
    console.log('[shots] window:', await raiseWindow());
    await browser.pause(1500);
    console.log('[shots] webview:', JSON.stringify(await browser.execute(() => ({
      sheets: document.styleSheets.length,
      inner: [window.innerWidth, window.innerHeight],
      dpr: window.devicePixelRatio,
    }))));
    await waitForEmails();
    await browser.pause(2500); // first sync settles: counts, state icons, alerts
    console.log('[shots] rows:', JSON.stringify(await browser.execute(() =>
      [...document.querySelectorAll('[data-testid="email-row"]')].slice(0, 8)
        .map((r) => (r.innerText || '').replace(/\s*\n\s*/g, ' | ')))));
  });

  (GROUPS ? it.skip : it)('captures the set', async function () {
    // SHOTS_PARK_MIGRATION=1: no seeded "Migrating INBOX" toast in any frame
    // (article shots, where it reads as a second operation in flight).
    if (process.env.SHOTS_PARK_MIGRATION === '1') {
      await browser.execute(() => window.__SETTINGS_STORE__?.getState().clearActiveMigration?.());
      await browser.pause(400);
      // The first scheduled backup starts right after launch, and its sidebar
      // chip reads "Backing up undefined +2" for a while. Let it finish first.
      const idle = await browser.waitUntil(() => browser.execute(() =>
        !/Backing up/.test(document.body.innerText)),
      { timeout: 120000, interval: 1000 }).then(() => true, () => false);
      console.log(`[shots] startup backup ${idle ? 'finished' : 'still running after 120s'}`);
    }
    // ── Reading ───────────────────────────────────────────────────────────
    await step('email-list-view', async () => {
      await clickRow(MARKERS.newsletter);
      // An HTML body renders inside an iframe, and iframe text never reaches
      // body.innerText — assert on the frame and the header instead.
      await expectState((s) => !s.viewerEmpty && s.iframes > 0 && s.text.includes(MARKERS.newsletter.slice(0, 12)),
        'newsletter body did not render');
    });

    await step('thread-view', async () => {
      await clickRow('Ana Brandt');
      await expectState((s) => s.threadHeaders >= 2, 'thread did not open');
    });

    // The green shield opened: SPF / DKIM / DMARC all pass on Ana's message.
    // Only a `verified` badge is clicked, so an amber one can never ship here.
    // The popover has no testid of its own; it is tagged in-page for the crop.
    await step('sender-verified', async () => {
      await resetToInbox();
      await clickRow('Ana Brandt');
      await expectState((s) => !s.viewerEmpty, 'Ana Brandt message did not open');
      await browser.waitUntil(() => browser.execute(() =>
        !!document.querySelector('[data-testid="sender-verification"][data-status="verified"]')),
      { timeout: 15000, interval: 300, timeoutMsg: 'no verified (green) sender badge on screen' });
      await browser.execute(() => {
        document.querySelector('[data-testid="sender-verification"][data-status="verified"]').click();
      });
      await expectState(hasText(L('email.header.authentication')), 'sender auth popover did not open');
      await browser.execute((title) => {
        const pop = [...document.querySelectorAll('[data-capture-overlay]')]
          .find((el) => el.offsetHeight > 0 && (el.innerText || '').includes(title));
        pop?.setAttribute('data-testid', 'sender-auth-popover');
      }, L('email.header.authentication'));
    });
    await browser.execute(() => document.body.click());

    // ── Row highlighting: the two Appearance options ──────────────────────
    // Threading goes flat first: the marking mode's lighter grey lands on the
    // REST of the open message's conversation, and grouped mode collapses that
    // conversation into the single row you just opened.
    await step('list-highlight-hover', async () => {
      await setSetting('threadMode', 'flat');
      await clickRow(MARKERS.thread);
      await expectState((s) => !s.viewerEmpty, 'no message open for the highlighting shots');
      await settleListForHighlightShot();
    });

    await step('list-highlight-selection', async () => {
      await setSetting('emailRowHighlight', 'selection');
      await expectState((s) => !s.viewerEmpty, 'the open message did not survive the setting change');
      await settleListForHighlightShot();
    });

    // Back to the appearance the rest of the run — and the seed — assumes.
    await setSetting('emailRowHighlight', 'hover');
    await setSetting('threadMode', 'expandable');
    await resetToInbox();

    await step('email-invoice-attachment', async () => {
      await clickRow(MARKERS.invoice);
      await expectState((s) => s.text.includes('invoice-CC-2026-0413.pdf'), 'attachment chip missing');
    });

    // ── Search ────────────────────────────────────────────────────────────
    await step('search-results', async () => {
      await resetToInbox();
      // Both controls carry a testid now. The old finders keyed on
      // `list.searchEmails`, which is the toggle's TITLE but not the input's
      // placeholder (`search.searchEmails`), so the fallback selector typed
      // into whichever input happened to be first in the document.
      if (!(await clickTestId('mail-search-toggle'))) throw new Error('search toggle not found');
      // The panel mounts on the next render. Typing into a null input used to
      // fail silently here and the step died two asserts later on a screen that
      // had never been searched.
      await expectState((s) => s.searchInput, 'search panel did not open');
      await browser.execute(() => {
        const input = document.querySelector('[data-testid="mail-search-input"]');
        input.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'Rack & Rind');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await browser.pause(900);
      // `search.search` and `workspace.search` are BOTH "Search", and the
      // toggle in the header comes first in the DOM — clicking by text hit the
      // toggle and closed the panel it had just opened. Submit the form the
      // panel owns instead.
      const submitted = await browser.execute(() => {
        const btn = document.querySelector('#mail-search-panel button[type="submit"]');
        if (!btn || btn.offsetHeight === 0) return false;
        btn.click();
        return true;
      });
      if (!submitted) await browser.keys(['Enter']);
      // The list header is the one place that says a search actually ran: it
      // swaps the mailbox name for "Search Results" only when searchActive.
      await expectState((s) => s.listTitle === L('list.searchResults'),
        'search results header missing', 20000);
      await browser.pause(800);
    });

    // ── Security ──────────────────────────────────────────────────────────
    await step('link-safety', async () => {
      // This used to click any button labelled `common.clear`, which is not the
      // control that ends a search — `resetToInbox` knows how, and has to run
      // here now that the search step actually searches.
      await resetToInbox();
      await browser.pause(800);
      await clickRow(MARKERS.phishing);
      await expectState((s) => !s.viewerEmpty && s.text.includes(MARKERS.phishing.slice(0, 12)),
        'phishing message did not open');
    });

    await step('link-safety-modal', async () => {
      const clicked = await browser.execute(() => {
        const frame = document.querySelector('iframe');
        const doc = frame?.contentDocument;
        const link = doc?.querySelector('a[href]');
        if (!link) return false;
        link.click();
        return true;
      });
      if (!clicked) throw new Error('no link inside the rendered body');
      await expectState((s) => [
        L('linkSafety.suspiciousLinkDetected'),
        L('linkSafety.dangerousLinkDetected'),
        L('linkSafety.linkTextSays'),
      ].some((phrase) => s.text.includes(phrase)),
        'link safety modal did not open');
    });
    // LinkSafetyModal passes its own `closeLabel` (Dialog's default is
    // `common.close`) — left open, this rode all the way into
    // `premium-scheduled-send`'s capture on the 2026-09 mini run.
    await closeMailDialog(L('common.cancel'));

    await step('reply-to-mismatch', async () => {
      await browser.execute((clear) => {
        for (const b of document.querySelectorAll('button')) {
          if (b.offsetHeight > 0 && (b.textContent || '').trim() === clear) b.click();
        }
      }, L('common.clear'));
      await browser.pause(500);
      await resetToInbox();
      await clickRow(MARKERS.replyTo);
      await browser.pause(700);
      if (!(await clickTestId('sender-insights-toggle'))) throw new Error('sender details toggle not found');
      await expectState((s) => s.insights, 'sender details did not open');
    });

    /**
     * The dialog, not just the glyph.
     *
     * `reply-to-mismatch` above shows the warning MARK on the row and in the
     * sender panel — useful, but it never opens the explanation. Settings →
     * Security lists "Reply-To domain mismatch" and needs the picture of what
     * that alert actually says, so this shoots the open dialog.
     *
     * Clicked by testid, not by aria-label: the label is translated, so a
     * capture keyed on it would find nothing in eight of nine locales.
     */
    await step('safety-reply-to-modal', async () => {
      if (!(await clickTestId('reply-to-alert-icon'))) throw new Error('reply-to warning glyph not found');
      await expectState((s) => s.text.includes(L('alert.replyTo.repliesWouldGo'))
                            || s.text.includes(L('alert.replyTo.sentDomain')),
        'reply-to dialog did not open');
    });
    // ReplyToAlertIcon's Dialog carries no custom closeLabel, so its X is
    // `common.close` (Dialog's default).
    await closeMailDialog(L('common.close'));

    await step('safety-sender-impersonation', async () => {
      // The reply-to dialog is already closed explicitly above now — this is
      // just the usual reset (clears the sender-insights popover
      // `reply-to-mismatch` opened, any lingering selection, etc).
      await resetToInbox();
      await clickRow(MARKERS.impersonation);
      await browser.pause(700);
      if (!(await clickTestId('sender-alert-icon'))) throw new Error('sender warning glyph not found');
      // Assert on the BODY copy, not the title: the title differs by severity
      // ('impersonation detected' vs 'suspicious sender name') and this fixture
      // must hit the red one — a yellow result means the fixture stopped
      // triggering Layer 0 and the shot would quietly show the wrong alert.
      await expectState((s) => s.text.includes(L('alert.sender.displayNameShows'))
                            && s.text.includes(L('alert.sender.senderImpersonationDetected')),
        'sender impersonation dialog did not open');
    });
    // SenderAlertIcon's Dialog also has no custom closeLabel — same default.
    // Without this, the impersonation dialog rode into every later shot until
    // something else happened to clear it (compose-email, premium-scheduled-send).
    await closeMailDialog(L('common.close'));

    // ── Compose ───────────────────────────────────────────────────────────
    await step('compose-email', async () => {
      await resetToInbox();
      // The keyboard shortcut needs focus in the list; the button never misses.
      if (!(await clickByText(L('sidebar.compose')))) await pressKey('c');
      // Belt and suspenders: a stale .mail-dialog (link-safety-modal /
      // safety-reply-to-modal / safety-sender-impersonation, all above this)
      // should already be closed by their own steps now — this fails loudly
      // instead of silently photographing compose with a dialog on top.
      await expectState((s) => s.compose && !s.mailDialog, 'compose did not open, or a stale .mail-dialog is still on screen');
      await browser.execute(() => {
        const set = (el, value) => {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, value);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const modal = document.querySelector('[data-testid="compose-modal"]');
        const to = modal?.querySelector('input');
        if (to) set(to, 'ana@sizzlemedia.co');
        const subject = document.querySelector('[data-testid="compose-subject"]');
        if (subject) set(subject, 'Rack & Rind — print-ready files are with Theo');
        const body = document.querySelector('[data-testid="compose-body"]');
        if (body) {
          body.innerHTML = '<p>Ana,</p><p>Final artwork is with Skewer — warmer hero, smoke down 20%, '
            + 'fonts outlined. Theo has the Friday press slot held, so we are printing on schedule.</p><p>Rowan</p>';
          body.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
      await browser.pause(800);
    });

    /**
     * Scheduled Send: a reply to Priya, whose mail is dated on New York's clock
     * (demoData `SENDER_TZ`). Opening the panel preselects her zone and says
     * why, and "Tomorrow 8am" lands in HER morning with both wall clocks
     * spelled out. Nothing closes it: `selection-dialog` starts with
     * resetToInbox, which discards this compose as it does compose-email's.
     *
     * The seeded migration never finishes, so waiting it out is no option:
     * its "Migrating INBOX 53%" toast would sit over this frame's corner. It
     * is parked for this shot and put back after it, for premium-migration
     * and every other shot that carries it.
     */
    let parkedMigration = null;
    await step('premium-scheduled-send', async () => {
      // WebDriver hands `undefined` back as null, so "no store" is its own flag.
      const parked = await browser.execute(() => {
        const store = window.__SETTINGS_STORE__;
        if (!store) return { ok: false };
        const { activeMigration, clearActiveMigration } = store.getState();
        clearActiveMigration();
        return { ok: true, activeMigration };
      });
      if (!parked.ok) throw new Error('__SETTINGS_STORE__ missing — is this a VITE_E2E build? (activeMigration)');
      parkedMigration = parked.activeMigration;
      await resetToInbox();
      if (!(await clickByText(L('sidebar.compose')))) await pressKey('c');
      // Same defensive check as compose-email: this is the shot the 2026-09
      // mini run actually caught a stale safety-sender-impersonation dialog
      // sitting on top of.
      await expectState((s) => s.compose && !s.mailDialog, 'compose did not open, or a stale .mail-dialog is still on screen');
      await setField('compose-to', SCHEDULED_REPLY.to);
      await setField('compose-subject', SCHEDULED_REPLY.subject);
      // insertText carries no newline; a paragraph is ProseMirror's own Enter.
      // Typing also moves focus off To, so its contacts dropdown stays shut.
      const [first, ...rest] = SCHEDULED_REPLY.body.split(/\n+/);
      await typeInBody(first);
      for (const line of rest) {
        await pressInBody('Enter');
        await typeInBody(line);
      }
      if (!(await clickTestId('compose-schedule-toggle'))) throw new Error('schedule toggle not found');
      if (!(await clickTestId('compose-later-tab-at'))) throw new Error('date & time tab not found');
      // The suggestion lands a beat after the panel opens (a daemon lookup of
      // her newest cached message). The zone alone could be a coincidence;
      // the note is what says it was suggested.
      await expectState((s) => s.scheduleTz === SCHEDULED_REPLY.tz && s.scheduleNote,
        `schedule panel did not suggest ${SCHEDULED_REPLY.tz}`);
      if (!(await clickTestId('compose-schedule-preset-tomorrow'))) throw new Error('tomorrow preset not found');
      await expectState((s) => s.scheduleTime && s.scheduleSends && s.scheduleTz === SCHEDULED_REPLY.tz,
        'picked time or its "sends ... your time" line missing');
      await expectState((s) => !s.migrationToast, 'the migration toast is still over the schedule panel');
    });
    if (parkedMigration) await setSetting('activeMigration', parkedMigration);

    // ── Bulk operations ───────────────────────────────────────────────────
    await step('selection-dialog', async () => {
      await resetToInbox();
      await browser.pause(600);
      if (!(await openBulkModal(L('workspace.selectMessages')))) throw new Error('bulk modal did not open');
      await expectState(hasText(L('bulk.ops.bulkEmailOperations')), 'bulk modal step 1 not on screen');
      await clickByText(L('bulk.ops.last90Days'));
      await expectState(hasText(SELECTED_COUNT), 'range selection produced no count');
      await browser.pause(900);
    });

    await step('selection-dialog-archive', async () => {
      await clickByText(L('common.next'));
      await browser.pause(800);
      if (!(await clickTestId('bulk-action-archive'))) throw new Error('archive action not offered');
      await expectState((s) => s.bulkConfirm, 'archive confirm not on screen');
    });

    await step('archive-progress', async () => {
      if (!(await clickTestId('bulk-step2-confirm'))) throw new Error('confirm not clickable');
      // "Operation" also matches "Operation Complete" — the shot then shows a
      // finished bar every time, which is what archive-success is for.
      //
      // The old assertion also matched a literal `of 66 emails`; the mailbox is
      // date-relative, so that count expired and the shot spun for 30s while
      // the real operation finished without it.
      await expectState((s) => IN_FLIGHT.some((phase) => s.text.includes(phase))
        && !s.text.includes(L('bulk.progress.operationComplete')), 'no in-flight progress UI', 30000);
    }, 150);

    await step('archive-success', async () => {
      await expectState((s) => s.text.includes(L('bulk.progress.operationComplete')), 'archive never completed', 180000);
    });

    // ── Vault ─────────────────────────────────────────────────────────────
    await step('local-vault', async () => {
      await resetToInbox();
      await browser.pause(600);
      // The source chips carry a per-mode `title` (`workspace.sourceHint.<id>`)
      // and that is an EXACT match; their visible labels are not what the
      // harness thought. See state-icons below for what the text finder cost.
      if (!(await clickByTitle(L('workspace.sourceHint.local')))) throw new Error('vault view mode not found');
      await expectState((s) => s.rows > 0, 'local view has no rows');
    });

    await step('state-icons', async () => {
      // The chip renders `sidebar.allMail` ("All mail"), not `sidebar.viewAll`
      // ("All") — and `clickByText` matches on startsWith, so English and
      // German passed by luck ("All mail" starts with "All", "Alle E-Mails"
      // with "Alle") while Italian skipped outright ("Tutta la posta" does not
      // start with "Tutto") and French silently clicked whatever else began
      // with "Tout". Match the exact per-mode title instead.
      if (!(await clickByTitle(L('workspace.sourceHint.all')))) throw new Error('all view mode not found');
      await expectState((s) => s.rows > 0, 'all view has no rows');
    });

    // ── Grouping ──────────────────────────────────────────────────────────
    await step('sender-grouped-view', async () => {
      if (!(await clickByTitle(L('list.groupSender')))) throw new Error('grouping toggle not found');
      await expectState((s) => s.grouped && s.senderRows > 0, 'sender groups did not render');
    });

    await step('sender-grouped-expanded', async () => {
      await browser.execute(() => {
        const rows = [...document.querySelectorAll('[data-testid="sender-group-row"]')];
        const busiest = rows.find((r) => (r.innerText || '').includes('Ana Brandt')) || rows[0];
        busiest?.click();
      });
      await browser.pause(1100);
    });

    // ── Chat view ─────────────────────────────────────────────────────────
    await step('chat-view', async () => {
      await clickByTitle(L('list.switchChronologicalView'));
      await browser.pause(600);
      await setSetting('viewStyle', 'chat');
      await expectState((s) => s.chat, 'chat view did not render');
    });

    await step('chat-view-chat', async () => {
      const opened = await browser.execute(() => {
        // Chat rows are nested divs, so several ancestors "contain" the name.
        // The clickable row is the SMALLEST of them — clicking an outer
        // container hits no handler and the shot silently repeats the list.
        const smallestMatch = (needle) => [...document.querySelectorAll('[data-testid="chat-view"] *')]
          .filter((el) => el.offsetHeight > 30 && (el.innerText || '').includes(needle))
          .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length)[0];
        const target = smallestMatch('Ana Brandt') || smallestMatch('Theo Lomas');
        if (!target) return false;
        target.click();
        return true;
      });
      if (!opened) throw new Error('no conversation to open in chat view');
      await browser.pause(1600);
    });

    await step('chat-view-thread', async () => {
      const opened = await browser.execute((needle) => {
        const target = [...document.querySelectorAll('[data-testid="chat-view"] *')]
          .filter((el) => el.offsetHeight > 30 && (el.innerText || '').includes(needle))
          .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length)[0];
        if (!target) return false;
        target.click();
        return true;
      }, THREAD_NEEDLE);
      if (!opened) throw new Error('no topic to open in chat view');
      // The bubble view is identified by its reply footer; bodies stream in one
      // fetch at a time behind it, so waiting on body text is a race.
      await expectState((s) => s.chat && s.text.includes(L('chat.bubble.reply')),
        'conversation bubbles did not render', 20000);
      await browser.pause(2500); // let every bubble body land before the shutter
    });

    // ── Multi-account ─────────────────────────────────────────────────────
    await step('unified-inbox', async () => {
      await setSetting('viewStyle', 'list');
      await browser.pause(800);
      if (!(await clickTestId('all-inboxes-btn'))) throw new Error('All Inboxes button not found');
      await expectState((s) => s.rows > 0 && s.text.includes(L('sidebar.allInboxes')), 'unified inbox did not load', 30000);
      await browser.pause(1500);
      // An empty reading pane reads as a dead app in a screenshot.
      await clickRow('Theo Lomas');
      await expectState((s) => !s.viewerEmpty, 'unified inbox message did not open');
    });

    // ── Explorer ──────────────────────────────────────────────────────────
    // Explorer is a mode of the message list, so it has to be left again
    // before anything downstream photographs a list: `resetToInbox` knows
    // nothing about it.
    await step('explorer-date', async () => {
      await resetToInbox();
      if (!(await clickTestId('mail-view-explorer'))) throw new Error('Explorer control not found');
      if (!(await setSelect('explorer-grouping', 'date'))) throw new Error('grouping select not found');
      await expectState((s) => s.explorer === 'date' && s.explorerGroups > 0, 'Explorer date groups did not render');
    });

    await step('explorer-sender', async () => {
      if (!(await setSelect('explorer-grouping', 'sender'))) throw new Error('grouping select not found');
      await expectState((s) => s.explorer === 'sender' && s.explorerGroups > 0, 'Explorer sender groups did not render');
    });

    await step('explorer-conversation', async () => {
      if (!(await setSelect('explorer-grouping', 'conversation'))) throw new Error('grouping select not found');
      await expectState((s) => s.explorer === 'conversation' && s.explorerGroups > 0,
        'Explorer conversation groups did not render');
    });

    /**
     * The panel is taller than the window, and the chart is the bottom half of
     * it. Left at scroll 0 the shot is all toolbar and half a bubble map, so
     * bring the tab strip up under the header and let the chart have the frame.
     */
    const frameInsights = () => browser.execute(() => {
      const scroller = document.querySelector('[data-testid="insights-page"] .insights-scroll');
      const tabs = document.querySelector('.insights-tabs');
      if (!scroller || !tabs) return false;
      // `offsetTop` is measured against the nearest positioned ancestor, which
      // is not this scroller — using it overshoots and pushes the tab strip
      // ("Sender map / Timeline / Activity") off the top edge, so the shot
      // loses the one element that says there are three views. Measure the
      // distance between the two rects instead.
      const delta = tabs.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16;
      scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + delta), behavior: 'instant' });
      return true;
    });

    // ── Insights ──────────────────────────────────────────────────────────
    // Insights hides the whole mail workspace while it is open, so it runs
    // after every list shot and closes itself before Settings.
    await step('insights-map', async () => {
      if (!(await clickTestId('mail-view-list'))) throw new Error('list view control not found');
      await browser.pause(600);
      if (!(await clickTestId('open-insights'))) throw new Error('Insights sidebar entry not found');
      // The snapshot reads every cached header, so `ready` can be several
      // seconds out; the panel is `inert` until then and photographs blank.
      await expectState((s) => s.insightsPage === 'ready', 'Insights snapshot never became ready', 60000);
      await expectState((s) => !s.text.includes(L('insights.noMail')), 'Insights found no mail to draw');
      await frameInsights();
    }, 1800);

    await step('insights-timeline', async () => {
      if (!(await clickTestId('insights-tab-timeline'))) throw new Error('timeline tab not found');
      await expectState((s) => s.insightsTab === 'insights-tab-timeline' && s.insightsPage === 'ready',
        'timeline panel did not open');
      await frameInsights();
    }, 1800);

    await step('insights-activity', async () => {
      if (!(await clickTestId('insights-tab-activity'))) throw new Error('activity tab not found');
      await expectState((s) => s.insightsTab === 'insights-tab-activity' && s.insightsPage === 'ready',
        'activity panel did not open');
      await frameInsights();
    }, 1800);

    // Leave Insights, or every shot below it photographs the workspace.
    await browser.execute(() => document.querySelector('[data-testid="insights-close"]')?.click());
    await browser.pause(1200);

    // Back to a real account before Settings. `unified-inbox` leaves the run in
    // All Inboxes, where `activeAccountId` resolves to no account — and Time
    // Capsule disables Take Snapshot on exactly that (`accountEmail` is
    // `accounts.find(a => a.id === resolvedAccountId)?.email`). `clickByText`
    // does not check `disabled`, so the click reported success and the shot
    // then waited 20s for a snapshot row that was never going to appear.
    await openWorkInbox();

    // ── Settings ──────────────────────────────────────────────────────────
    await step('settings-appearance', async () => {
      await openAppearance('colors');
      await expectState((s) => s.settingsPage === 'appearance' && s.text.includes(L('settings.colors.palette')),
        'appearance colors section not on screen');
    });

    // The Window section is what the website's "can I change the layout"
    // answers point at: mail view, reading pane, folder navigation in one frame.
    await step('settings-layout', async () => {
      await openAppearance('window');
      await expectState((s) => s.settingsPage === 'appearance' && s.text.includes(L('workspace.readingPane')),
        'appearance layout section not on screen');
    });

    await step('settings-storage', async () => {
      if (!(await clickByText(L('settings.tab.storage')))) throw new Error('storage tab not found');
      await expectState((s) => s.settings && s.text.includes(L('settings.storage.storageStatus')), 'storage tab not on screen');
      await browser.pause(900);
    });

    await step('settings-backup', async () => {
      if (!(await clickByText(L('settings.tab.backup')))) throw new Error('backup tab not found');
      // The Backup section opens on its "Backup" sub-tab by default
      // (BackupRestore.jsx — ZIP/MBOX export-import), which has no vault path
      // at all. `settings.backup.backupSettings` is that DEFAULT sub-tab's own
      // label, always present in the tab strip regardless of which sub-tab is
      // active, so asserting on it alone proved nothing about which one was
      // open — the DETAILS crop below (vault-path) always SKIPped. Click into
      // the "Backup Settings" sub-tab explicitly; that's BackupConfig.jsx.
      if (!(await clickByText(L('settings.backup.backupSettings')))) throw new Error('backup settings sub-tab not found');
      await expectState((s) => s.settings && s.text.includes(L('settings.backup.backupSettings')), 'backup tab not on screen');
      await browser.pause(900);
    });

    await step('settings-backup-schedule', async () => {
      if (!(await clickByText(L('settings.backup.backupSchedule')))) throw new Error('backup schedule tab not found');
      await expectState((s) => s.settings && s.text.includes(L('settings.backup.backupSchedule')), 'backup schedule not on screen');
      await browser.pause(900);
    });

    await step('settings-security', async () => {
      await openSettings(); // SHOTS_ONLY can skip the step that opened it
      await browser.pause(500);
      await clickByText(L('settings.tab.privacySecurity'));
      if (!(await clickByText(L('settings.tab.security')))) throw new Error('security tab not found');
      await expectState((s) => s.settings && s.text.includes(L('settings.security.linkSafetyScanning')), 'security tab not on screen');
      await browser.pause(900);
    });

    await step('settings-time-capsule', async () => {
      if (!(await clickByText(L('settings.tab.timeCapsule')))) throw new Error('time capsule tab not found');
      // With billingProfile seeded the real panel renders for every locale —
      // wait for the create-snapshot control, which exists only once the
      // feature is unlocked. Matching the gate copy here would have passed
      // forever and never noticed entitlement working.
      await expectState((s) => s.settings && s.text.includes(L('timeCapsule.takeSnapshot')),
        'time capsule tab not on screen');
      await browser.pause(900);
    });

    // ── Premium features ─────────────────────────────────────────────────
    //
    // billingProfile is seeded premium (wdio.screenshots.conf.js), so every
    // one of these renders the real feature, not the blur overlay or the
    // upsell card. Each step opens Settings itself rather than assuming it is
    // still open from the previous one, so SHOTS_ONLY can capture any single
    // one of these standalone.

    await step('premium-backup-schedule', async () => {
      await openSettings();
      await browser.pause(500);
      await clickByText(L('settings.tab.backup'));
      await browser.pause(400);
      // The gated schedule/verification UI lives one level deeper, in the
      // Backup tab's own "Backup Schedule" sub-tab (BackupSettings.jsx:10) —
      // the top-level tab opens on the ungated "Backup Settings" sub-tab
      // first, which is why the wait below never used to see it.
      if (!(await clickByText(L('settings.backup.backupSchedule')))) throw new Error('backup schedule sub-tab not found');
      await browser.pause(400);
      // The frequency picker only renders once the global switch is on
      // (seeded backupGlobalEnabled) — the free state shows a disabled toggle
      // and nothing below it.
      await expectState(hasText(L('settings.backup.schedule.backupFrequency')),
        'backup frequency picker not on screen');
    });

    await step('premium-backup-hours', async () => {
      await openSettings();
      await browser.pause(500);
      await clickByText(L('settings.tab.backup'));
      await browser.pause(400);
      if (!(await clickByText(L('settings.backup.backupSchedule')))) throw new Error('backup schedule sub-tab not found');
      await browser.pause(400);
      // "At set hours" is the only frequency that reveals the 24-hour grid, and
      // WebDriver's own select handling never reaches React's onChange inside
      // WKWebView — the first run of this step skipped in every locale with the
      // grid never rendered. Write the config on the store the VITE_E2E build
      // publishes instead; the grid appearing below IS the proof it took.
      // A morning/midday/night trio photographs as a schedule somebody chose
      // rather than as the 03:00 the picker seeds itself with.
      await browser.execute(() => {
        window.__SETTINGS_STORE__.getState().setBackupGlobalConfig({ interval: 'hours', hours: [7, 12, 22] });
      });
      await $('[data-testid="backup-hours-picker"] [data-hour="22"]').waitForExist({ timeout: 10000 });
      await browser.pause(400);
      // The hint under the grid exists only while the grid does, so this fails
      // loudly if the select never took the change.
      await expectState(hasText(L('settings.backup.schedule.pickHours')),
        'hour picker not on screen');
    });

    await step('premium-backup-health', async () => {
      await openSettings();
      await browser.pause(500);
      await clickByText(L('settings.tab.backup'));
      await browser.pause(400);
      // The gated schedule/verification UI lives one level deeper, in the
      // Backup tab's own "Backup Schedule" sub-tab (BackupSettings.jsx:10) —
      // the top-level tab opens on the ungated "Backup Settings" sub-tab
      // first, which is why the wait below never used to see it.
      if (!(await clickByText(L('settings.backup.backupSchedule')))) throw new Error('backup schedule sub-tab not found');
      await browser.pause(400);
      if (!(await clickByText(L('settings.backup.account.verifyBackupCoverage')))) {
        throw new Error('verify backup coverage control not found');
      }
      // A real check against the mock IMAP server and the local maildir —
      // reachable at all only because the account card is unlocked.
      // The tree lost its testid to the i18n/a11y sweep, and so did the locked
      // overlay — but the overlay still blurs a LIVE copy of the card under
      // `aria-hidden="true"`, and pointer-events-none does not stop the
      // el.click() clickByText uses, so a locked run still mounts the tree in
      // there. The only table on this page is the folder tree; one that is NOT
      // inside the aria-hidden copy is both "the tree rendered" and "the seed
      // unlocked it".
      await browser.waitUntil(async () => browser.execute(() =>
        [...document.querySelectorAll('[data-testid="settings-content"][data-page="backup"] table')]
          .some((el) => !el.closest('[aria-hidden="true"]'))),
        { timeout: 15000, interval: 400,
          timeoutMsg: 'backup verification tree not on screen, or still behind the locked overlay' });
      // BackupAccountCard does not omit the locked UI, it BLURS a live copy of
      // it (opacity/blur + pointer-events-none, with an upsell on top) — and
      // pointer-events-none does not stop the el.click() clickByText uses, so
      // the button above is reachable and the tree still mounts even locked.
      // Only this overlay's absence actually proves the seed unlocked it.
      if (await $('[data-testid="backup-schedule-locked"]').isExisting()) {
        throw new Error('backup card is still behind the locked overlay — entitlement not applied');
      }
      // Best-effort only: appPct is computed live from the mock server vs. the
      // local vault (BackupVerificationTree.jsx), and this step runs late,
      // after several list/search/archive steps that keep the sync in flux.
      // Wait up to 15s for the "app" coverage chip to read 100% so the crop
      // shows green rather than the mid-sync orange the brief warns about; if
      // it never gets there, proceed anyway and photograph whatever coverage
      // is real at that moment — a stale wait here would be worse than an
      // honest partial number.
      try {
        await browser.waitUntil(() => browser.execute(() => {
          const tree = document.querySelector('[data-testid="backup-verification-tree"]');
          const chip = tree?.querySelector('span[class*="rounded-full"]');
          const match = (chip?.textContent || '').match(/(\d+)\s*%/);
          return !!match && Number(match[1]) >= 100;
        }), { timeout: 15000, interval: 500 });
      } catch { /* proceed with whatever coverage is real right now */ }
      await browser.pause(400);
    });

    await step('premium-cleanup', async () => {
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('settings.tab.cleanup')))) throw new Error('cleanup tab not found');
      // Two failures wear the same message otherwise: a nav click that missed,
      // and a panel that never finished. `data-page` separates them.
      await expectState((s) => s.settingsPage === 'cleanup', 'cleanup tab did not open');
      // The classifier auto-runs against the demo mailbox the moment this view
      // mounts unlocked. The summary grid lost its testid to the i18n sweep; a
      // row checkbox is the same branch and a stronger claim — it exists only
      // once premium AND real results have landed, never on the lock screen or
      // the "classifying" screen.
      await $('[data-testid="settings-content"][data-page="cleanup"] input[type="checkbox"]')
        .waitForExist({ timeout: 45000 });
    }, 1200);

    await step('premium-auto-cleanup', async () => {
      await openSettings();
      await browser.pause(500);
      await clickByText(L('settings.tab.storage'));
      await browser.pause(600);
      // Two seeded rules (wdio.screenshots.conf.js) so this shows configured
      // rules rather than "no rules yet".
      // Rule rows lost their testid; the section keeps `settings-auto-cleanup`
      // and each rule still renders its enable switch, which the locked branch
      // does not.
      const row = await $('[data-testid="settings-auto-cleanup"] [role="switch"]');
      await row.waitForExist({ timeout: 8000 });
      // NOT `row.scrollIntoView()` (the wdio element command): tauri-wd
      // executes it via a WebDriver element reference that does not resolve
      // to a real DOM node on this driver ("elem.scrollIntoView is not a
      // function"), the same class of gap noted at the top of this file for
      // `waitForDisplayed`. Scroll a real DOM element from inside the page.
      await browser.execute(() => {
        document.querySelector('[data-testid="settings-auto-cleanup"] [role="switch"]')
          ?.scrollIntoView({ behavior: 'instant', block: 'center' });
      });
    });

    await step('premium-time-capsule', async () => {
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('settings.tab.timeCapsule')))) throw new Error('time capsule tab not found');
      await expectState((s) => s.settingsPage === 'time-capsule', 'time capsule tab did not open');
      await browser.pause(400);
      // Snapshots live on disk, not in seeded settings — take a real one from
      // the already-synced demo mailbox so the list shows an actual entry
      // instead of "no snapshots yet".
      // `clickByText` treats a disabled button as a hit, which is how this
      // waited out its whole timeout instead of failing in one line.
      const snapshot = await browser.execute((label) => {
        for (const b of document.querySelectorAll('button')) {
          if (b.offsetHeight > 0 && (b.textContent || '').trim().startsWith(label)) {
            if (b.disabled) return 'disabled';
            b.click();
            return 'clicked';
          }
        }
        return 'missing';
      }, L('timeCapsule.takeSnapshot'));
      if (snapshot !== 'clicked') throw new Error(`take snapshot control ${snapshot}`);
      // Rows lost their testid and gained role="button" in the a11y sweep.
      // Everything else clickable on this page is a real <button>, so the div
      // is unambiguous — but a `waitForExist` that times out says only that,
      // while the panel may be showing "creating", an error and a Retry, or an
      // empty list. Assert through the probe so the failure carries the screen.
      await expectState((s) => s.snapshotRows > 0, 'snapshot list never showed a row', 60000);
    }, 1000);

    // Tracker removal: the switch and the stripped-beacon sample, not the upsell
    // card — with billingProfile seeded the real view renders for everyone.
    await step('premium-tracker-blocking', async () => {
      await openSettings();
      await browser.pause(500);
      await clickByText(L('settings.tab.privacySecurity'));
      await clickByText(L('settings.tab.tracking'));
      await browser.pause(400);
      // Wait for a control that exists only when the feature is unlocked. Waiting
      // on the gate copy would pass forever and prove nothing.
      // The toggle's testId became a label in the a11y sweep; the switch is
      // still rendered only for premium, and the free branch shows a Lock chip
      // with no switch at all.
      await $('[data-testid="settings-tracker-blocking"] [role="switch"]').waitForExist({ timeout: 5000 });
      if (await $('[data-testid="tracker-upsell"]').isExisting()) {
        throw new Error('tracker panel is still showing the upsell — entitlement not applied');
      }
    });

    await step('premium-migration', async () => {
      await openSettings();
      await browser.pause(500);
      await clickByText(L('settings.tab.migration'));
      // A seeded in-flight job (wdio.screenshots.conf.js) so the shot shows
      // real progress and a folder checklist — "progress you can watch" —
      // instead of step 1 of an empty wizard.
      // `migration-progress` is gone, and the blurred-live-tree gate with it:
      // a locked run now renders only a static gate card with no accounts on
      // it. The progress view draws the seeded job's source and destination
      // addresses, so the seeded email IS the assertion — a value, not a
      // translated string, so it holds in every locale and proves the unlock at
      // the same time.
      const migrationSource = browser.demoAccounts[0].email;
      await expectState((s) => s.settingsPage === 'migration' && s.text.includes(migrationSource),
        'seeded migration progress not on screen (or the panel is still gated)');
      await browser.pause(400);
    });

    await step('premium-server-change', async () => {
      await openSettings();
      await browser.pause(500);
      await clickByText(L('settings.tab.accounts'));
      await browser.pause(500);
      // Unlike the rest of this section, Change Server has no entitlement gate
      // today — the modal opens for every user. This shot proves the guided
      // flow renders; it is not evidence of an unlock.
      // Accounts grew sub-tabs and opens on Profile; Change Server lives in
      // Connection, so the old single click looked at a page that no longer
      // holds it.
      if (!(await clickByText(L('settings.accounts.sectionConnection')))) {
        throw new Error('accounts connection sub-tab not found');
      }
      await browser.pause(400);
      if (!(await clickByText(L('settings.accounts.changeServer')))) throw new Error('change server control not found');
      await expectState(hasText(L('changeServer.imapHost')), 'change server dialog not on screen');
    });

    await step('premium-export-image', async () => {
      await closeSettings();
      await browser.pause(500);
      await resetToInbox();
      // `unified-inbox` left the run in All Inboxes and nothing switched back;
      // this row lives in one mailbox, and the unified list is chunked and
      // virtualized, so a row finder scanning mounted nodes never sees it.
      await openWorkInbox();
      await expectState((s) => s.rows > 0 && !s.settings, 'not back on the work inbox');
      await clickRow(MARKERS.newsletter);
      await browser.pause(500);
      // Was `clickByTitle('Export')` with a comment explaining that the action
      // bar hardcoded English. `77fd5ca7` localized EmailActionBar, so the
      // literal stopped matching and this step skipped in all eight non-English
      // locales — English kept passing, which is why it went unnoticed. The
      // stale premium-export-image captures from the previous sweep survived,
      // so the run looked like it had produced them.
      if (!(await clickByTitle(L('common.export')))) throw new Error('export control not found');
      await expectState(hasText(L('export.dialog.mirrorRemoteContent')), 'export dialog not on screen');
    });

    await step('premium-focus-session', async () => {
      await pressKey('Escape');            // the export dialog from the previous step
      await closeSettings();
      await browser.pause(400);
      await resetToInbox();
      if (!(await clickTestId('focus-button'))) throw new Error('focus button not found');
      await $('[data-testid="focus-dialog"]').waitForExist({ timeout: 5000 });
      // Open with the default (25) then pick 45, so the shot proves the selected chip is the one
      // just clicked - this is the repro for the "previous preset stays lit" report.
      if (!(await clickTestId('focus-preset-45'))) throw new Error('45 preset not found');
      await browser.pause(300);
      // Nothing closes the dialog here: `step` takes the shot AFTER this
      // returns, so an Escape would photograph the inbox.
    });
    // The comment this replaced assumed the NEXT step's closeSettings() would
    // clear this via its own Escape — it does not: closeSettings() checks
    // `[data-testid="settings-page"]` specifically and returns immediately
    // when Settings isn't open (it never was here), so it never touches this
    // dialog at all. Left open, it rode into every shot from `shortcuts-modal`
    // through `final-inbox` — `tags` and `custom-fields` came out as flat
    // grey/dark blocks because of it. Close it without starting a session.
    await closeMailDialog(L('common.close'));

    await step('shortcuts-modal', async () => {
      await closeSettings();
      await browser.pause(700);
      await pressKey('?');
      await expectState((s) => s.shortcuts && !s.focusDialog, 'shortcuts modal did not open, or the focus dialog is still on screen');
    });
    // `?` toggles the panel; left open it covered every later shot's crop.
    if (await browser.execute(() => !!document.querySelector('[data-testid="shortcuts-modal"]'))) {
      await pressKey('?');
      try {
        await browser.waitUntil(() => browser.execute(() => !document.querySelector('[data-testid="shortcuts-modal"]')),
          { timeout: 4000, interval: 200 });
      } catch { await closeMailDialog(L('common.close')); }
    }

    // ── Templates / Auto Tags / Views / Tags / Custom Fields / Undo Send ──
    //
    // Added after every other shot: each opens its own surface from scratch
    // (SHOTS_ONLY=<name> works standalone) and none is a prerequisite for
    // anything above. Kept right before `final-inbox` so that shot still
    // closes the run on a plain, undecorated inbox.

    await step('settings-templates', async () => {
      await pressKey('Escape');
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('settings.tab.templates')))) throw new Error('templates tab not found');
      await expectState((s) => s.settings && s.settingsPage === 'templates', 'templates tab did not open');
      const templateName = 'Quick Thanks';
      // The demo profile seeds no templates, so this panel is always empty the
      // first time it is opened in a run — create one so the shot shows a real
      // saved template rather than the empty state.
      if (!(await clickByText(L('settings.templates.addTemplate')))) throw new Error('add template button not found');
      await browser.pause(300);
      if (!(await setByAriaLabel(L('settings.templates.templateName'), templateName))) throw new Error('template name input not found');
      if (!(await setByAriaLabel(L('settings.templates.templateBody'), 'Thanks so much, appreciate it!'))) throw new Error('template body input not found');
      if (!(await clickButtonText(L('common.save'), '[data-testid="settings-templates"]'))) throw new Error('save template button not found');
      await expectState((s) => s.settingsPage === 'templates' && s.text.includes(templateName), 'template was not saved');
    });

    await step('settings-auto-tags', async () => {
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('autoTag.tabLabel')))) throw new Error('auto-tags tab not found');
      await expectState((s) => s.settings && s.settingsPage === 'auto-tags', 'auto-tags tab did not open');
      const ruleName = 'Receipts';
      // Empty by default (no seed) — add one rule so the crop shows a real,
      // configured rule instead of "no rules yet". The rule needs a tag; the
      // editor's own inline "new tag" field creates one without touching the
      // TomSelect widget next to it (a third-party combobox not worth driving
      // here when a plain input + button does the same job).
      if (!(await clickByText(L('autoTag.newRule')))) throw new Error('new rule button not found');
      await browser.pause(300);
      if (!(await setByAriaLabel(L('autoTag.name'), ruleName))) throw new Error('rule name input not found');
      if (!(await setByAriaLabel(L('autoTag.instruction'), 'Tag receipts and invoices'))) throw new Error('rule instruction input not found');
      if (!(await setByAriaLabel(L('autoTag.newTagPlaceholder'), ruleName))) throw new Error('new tag name input not found');
      if (!(await clickButtonText(L('autoTag.newTag'), '[data-testid="settings-auto-tags"]'))) throw new Error('new tag button not found');
      // createTag is a daemon round trip; the Save button stays disabled until
      // the new tag's id lands in the form.
      await browser.waitUntil(() => browser.execute((label) => {
        const btn = [...document.querySelectorAll('[data-testid="settings-auto-tags"] button')]
          .find((b) => (b.textContent || '').trim() === label);
        return !!btn && !btn.disabled;
      }, L('common.save')), { timeout: 8000, interval: 300, timeoutMsg: 'save rule button never enabled (tag not created?)' });
      if (!(await clickButtonText(L('common.save'), '[data-testid="settings-auto-tags"]'))) throw new Error('save rule button not found');
      await expectState((s) => s.settingsPage === 'auto-tags' && s.text.includes(ruleName), 'auto-tag rule was not saved');
    });

    await step('settings-views', async () => {
      await openSettings();
      await browser.pause(500);
      // Unscoped, this matched the SIDEBAR's own "Views" fold toggle first
      // (SidebarViews.jsx's `<button data-testid="views-fold"><h2>{t('views.section')}</h2></button>`,
      // same label, still on screen with a real height behind the modal) —
      // that button collapses the sidebar's saved-views list, not the
      // Settings tab, so `settingsPage` stayed on whatever tab was open
      // before. Scope the click to the settings dialog's own nav.
      if (!(await clickByText(L('views.section'), '[data-testid="settings-page"] button'))) {
        throw new Error('views tab not found');
      }
      await expectState((s) => s.settings && s.settingsPage === 'views', 'views tab did not open');
      const viewName = 'Invoices';
      if (!(await clickTestId('views-new'))) throw new Error('new view button not found');
      await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="view-editor-form"]')),
        { timeout: 8000, interval: 300, timeoutMsg: 'view editor did not open' });
      await setField('view-name', viewName);
      await setField('view-query', 'invoice');
      if (!(await browser.execute(() => {
        const btn = document.querySelector('[data-testid="view-editor-form"] button[type="submit"]');
        if (!btn || btn.offsetHeight === 0) return false;
        btn.click();
        return true;
      }))) throw new Error('view save button not found');
      await expectState((s) => s.settingsPage === 'views' && s.text.includes(viewName), 'view was not saved');
    });

    /**
     * Assigning a tag has no standalone "add tag" control — it is a Quick
     * Action, configured once (Settings > Appearance > Quick Actions) and then
     * fired from wherever that action was placed. The reader surface (the open
     * message's own toolbar) avoids the row surface's hover-revealed icons,
     * which nothing here can simulate (no CSS :hover).
     *
     * This mutates the GLOBAL reader quick-action config, so it is restored
     * right after the shot — the rest of the run, and the seed, assume the
     * defaults.
     */
    let priorReaderQuickActions = null;
    await step('tags', async () => {
      priorReaderQuickActions = await browser.execute(() => {
        const qa = window.__SETTINGS_STORE__?.getState()?.quickActions;
        return qa ? JSON.parse(JSON.stringify(qa)) : null;
      });
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('settings.appearance.appearance')))) throw new Error('Appearance tab not found');
      await browser.pause(500);
      if (!(await clickByText(L('quickActions.title')))) throw new Error('Quick Actions section not found');
      await browser.pause(400);
      if (!(await clickByText(L('quickActions.surface.reader')))) throw new Error('reader surface tab not found');
      await browser.pause(400);
      if (!(await browser.execute((label, value) => {
        const select = [...document.querySelectorAll('select')].find((el) => el.getAttribute('aria-label') === label);
        if (!select || select.offsetHeight === 0) return false;
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, value);
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, L('quickActions.action'), 'tag'))) throw new Error('quick action type select not found');
      await browser.pause(400);
      const TAG_NAME = 'VIP';
      if (!(await browser.execute((name) => {
        const input = document.querySelector('.quick-actions-parameter label:nth-of-type(2) input');
        if (!input || input.offsetHeight === 0) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, name);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }, TAG_NAME))) throw new Error('new label name input not found');
      if (!(await clickByAriaLabel(L('quickActions.addAction')))) throw new Error('add quick action button not found');
      await expectState(hasText(TAG_NAME), 'tag quick action not added');
      await resetToInbox();
      await openWorkInbox();
      await clickRow(MARKERS.newsletter);
      await expectState((s) => !s.viewerEmpty, 'no message open to tag');
      if (!(await browser.execute(() => {
        const btn = document.querySelector('[data-quick-action="tag"]');
        if (!btn || btn.offsetHeight === 0) return false;
        btn.click();
        return true;
      }))) throw new Error('tag quick action button not found in reader');
      await expectState(hasText(TAG_NAME), 'tag chip did not appear on the row');
    });
    if (priorReaderQuickActions) {
      await browser.execute((qa) => { window.__SETTINGS_STORE__.setState({ quickActions: qa }); }, priorReaderQuickActions);
    }

    await step('custom-fields', async () => {
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('settings.navigation.mailPreferences')))) throw new Error('Mail preferences tab not found');
      await browser.pause(500);
      if (!(await clickByText(L('fields.section')))) throw new Error('Fields sub-tab not found');
      await browser.pause(400);
      const FIELD_NAME = 'Priority';
      if (!(await setField('new-field-name', FIELD_NAME))) throw new Error('new field name input not found');
      if (!(await setField('new-field-kind', 'text'))) throw new Error('new field kind select not found');
      if (!(await browser.execute(() => {
        const btn = document.querySelector('[data-testid="new-field-form"] button[type="submit"]');
        if (!btn || btn.offsetHeight === 0) return false;
        btn.click();
        return true;
      }))) throw new Error('add field button not found');
      let fieldId = null;
      await browser.waitUntil(async () => {
        fieldId = await browser.execute(() => {
          const row = document.querySelector('[data-testid^="field-row-"]');
          return row ? row.getAttribute('data-testid').replace('field-row-', '') : null;
        });
        return !!fieldId;
      }, { timeout: 8000, interval: 300, timeoutMsg: 'new field never appeared in the list' });
      await closeSettings();
      await browser.pause(400);
      await resetToInbox();
      await openWorkInbox();
      await clickRow(MARKERS.invoice);
      await expectState((s) => !s.viewerEmpty, 'no message open to set a field on');
      await browser.waitUntil(() => browser.execute((id) => {
        const el = document.querySelector(`[data-testid="field-input-${id}"]`);
        return !!el && el.offsetHeight > 0;
      }, fieldId), { timeout: 8000, interval: 300, timeoutMsg: 'field strip did not render for this account' });
      const FIELD_VALUE = 'Urgent';
      await browser.execute((id, value) => {
        const el = document.querySelector(`[data-testid="field-input-${id}"]`);
        if (!el) return;
        el.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, value);
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      }, fieldId, FIELD_VALUE);
      await browser.pause(600);
    });

    /**
     * The undo window, not the send itself: a real delivery would mutate the
     * mock server for the rest of the run, so this holds the send at a 15s
     * delay, photographs the toast, then cancels it in the cleanup line below
     * — never letting the mail actually go out.
     */
    await step('undo-send-toast', async () => {
      await resetToInbox();
      if (!(await clickByText(L('sidebar.compose')))) await pressKey('c');
      await expectState((s) => s.compose, 'compose did not open for undo-send-toast');
      await setField('compose-to', 'ana@sizzlemedia.co');
      await setField('compose-subject', 'Quick note');
      await typeInBody('Sending this in a moment.');
      await setField('compose-delay', 15);
      if (!(await clickTestId('compose-send'))) throw new Error('send button not found or disabled');
      await expectState((s) => s.undoToast, 'undo-send toast did not appear');
    });
    await browser.execute(() => { document.querySelector('[data-testid="undo-send-btn"]')?.click(); });
    await browser.pause(400);

    // ── Article set: manual backup, saved views, Archive & delete ─────────
    //
    // Late on purpose: Archive & delete really deletes from the mock server,
    // so it runs after every shot that needs the full mailbox.

    /** Width % of the first account card's backup bar, or -1 with no bar. */
    const backupBarWidth = () => browser.execute(() => {
      const card = document.querySelector('[data-testid="backup-account-card"]');
      const bar = card?.querySelector('[data-testid="backup-card-bar"]');
      if (!bar || bar.offsetHeight === 0) return -1;
      return parseFloat(bar.style.width) || 0;
    });

    /** Settings > Backup > Backup Schedule, then "Back up now" on the first account card. */
    const startManualBackup = async () => {
      await resetToInbox();
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('settings.tab.backup')))) throw new Error('backup tab not found');
      await browser.pause(400);
      if (!(await clickByText(L('settings.backup.backupSchedule')))) throw new Error('backup schedule sub-tab not found');
      await browser.pause(800);
      // A scheduled run can hold the button disabled for a moment.
      await browser.waitUntil(() => browser.execute(() => {
        const btn = [...document.querySelectorAll('[data-testid="backup-account-card"] [data-testid="backup-now-button"]')]
          .find((b) => b.offsetHeight > 0 && !b.disabled && !b.closest('[aria-hidden="true"]'));
        if (!btn) return false;
        btn.click();
        return true;
      }), { timeout: 60000, interval: 300, timeoutMsg: 'Back up now button not found or stayed disabled' });
    };

    await step('backup-now-progress', async () => {
      await resetToInbox();
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('settings.tab.backup')))) throw new Error('backup tab not found');
      await browser.pause(400);
      if (!(await clickByText(L('settings.backup.backupSchedule')))) throw new Error('backup schedule sub-tab not found');
      await browser.pause(800);
      const clicked = await browser.execute(() => {
        const btn = [...document.querySelectorAll('[data-testid="backup-account-card"] [data-testid="backup-now-button"]')]
          .find((b) => b.offsetHeight > 0 && !b.disabled && !b.closest('[aria-hidden="true"]'));
        if (!btn) return false;
        btn.click();
        return true;
      });
      if (!clicked) throw new Error('Back up now button not found or disabled');
      // An in-flight frame, as far along as the run allows: past 60%, or
      // whatever it reads after 4s of progress.
      const started = Date.now();
      let firstSeen = 0;
      let last = '';
      for (;;) {
        const width = await backupBarWidth();
        last = await browser.execute(() => {
          const card = document.querySelector('[data-testid="backup-account-card"]');
          const btn = card?.querySelector('[data-testid="backup-now-button"]');
          return `button="${(btn?.textContent || '').trim()}" disabled=${!!btn?.disabled} card="${(card?.innerText || '').replace(/\s+/g, ' ').slice(-300)}"`;
        });
        if (width >= 0) {
          firstSeen = firstSeen || Date.now();
          if (width >= 60 || Date.now() - firstSeen > 4000) break;
        } else if (firstSeen) {
          throw new Error(`backup finished before an in-flight frame; ${last}`);
        }
        if (Date.now() - started > 30000) throw new Error(`backup progress never appeared in 30s; ${last}`);
        await browser.pause(100);
      }
      console.log(`[shots] backup bar at ${await backupBarWidth()}%; ${last}`);
    }, 0);

    await step('backup-now-done', async () => {
      // "Done!" stays for two seconds after a success (BackupAccountCard);
      // after that the card's verdict says where everything is.
      // Standalone unless backup-now-progress already started the run.
      if (ONLY.length && !ONLY.includes('backup-now-progress')) await startManualBackup();
      let last = '';
      await browser.waitUntil(async () => {
        const r = await browser.execute((done) => {
          const card = document.querySelector('[data-testid="backup-account-card"]');
          const btn = card?.querySelector('[data-testid="backup-now-button"]');
          const text = (btn?.textContent || '').trim();
          const idle = !!btn && !btn.disabled && !card.querySelector('[data-testid="backup-card-progress"]');
          return { ok: text.includes(done) || (idle && ['safe', 'thisComputer'].includes(card.querySelector('[data-testid="backup-verdict"]')?.dataset.verdict)),
            text, card: (card?.innerText || '').replace(/\s+/g, ' ').slice(-300) };
        }, L('settings.backup.account.done'));
        last = `button="${r.text}" card="${r.card}"`;
        return r.ok;
      }, { timeout: 120000, interval: 150 }).catch(() => { throw new Error(`manual backup never reported Done; ${last}`); });
      console.log(`[shots] backup done: ${last}`);
    }, 0);

    await step('sidebar-views', async () => {
      const VIEW = 'Unread from people';
      await resetToInbox();
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('views.section'), '[data-testid="settings-page"] button'))) throw new Error('views tab not found');
      await expectState((s) => s.settings && s.settingsPage === 'views', 'views tab did not open');
      // The three starters (Needs reply, Starred, Attachments) ship with every
      // profile; one view of our own sits beside them.
      if (!(await browser.execute((name) => document.body.innerText.includes(name), VIEW))) {
        if (!(await clickTestId('views-new'))) throw new Error('new view button not found');
        await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="view-editor-form"]')),
          { timeout: 8000, interval: 300, timeoutMsg: 'view editor did not open' });
        await setField('view-name', VIEW);
        if (!(await clickTestId('view-icon-inbox'))) throw new Error('view icon not found');
        if (!(await clickTestId('view-unread-yes'))) throw new Error('unread filter not found');
        if (!(await clickTestId('view-notFromMe'))) throw new Error('not-from-me filter not found');
        if (!(await browser.execute(() => {
          const btn = document.querySelector('[data-testid="view-editor-form"] button[type="submit"]');
          if (!btn || btn.offsetHeight === 0) return false;
          btn.click();
          return true;
        }))) throw new Error('view save button not found');
        await expectState((s) => s.settingsPage === 'views' && s.text.includes(VIEW), 'view was not saved');
      }
      await closeSettings();
      await browser.pause(600);
      await openWorkInbox();
      await browser.execute(() => {
        const fold = document.querySelector('[data-testid="views-fold"]');
        if (fold && fold.getAttribute('aria-expanded') === 'false') fold.click();
      });
      await browser.pause(400);
      if (!(await clickTestId('view-row-builtin-needs-reply'))) throw new Error('Needs reply view row not found');
      await browser.waitUntil(() => browser.execute(() =>
        !!document.querySelector('[data-testid="view-row-builtin-needs-reply"].is-active, [data-testid="view-folders-builtin-needs-reply"]')
        && !document.querySelector('[data-testid="views-unavailable"]')
        && document.querySelectorAll('[data-testid="email-row"]').length > 0),
      { timeout: 60000, interval: 500, timeoutMsg: 'Needs reply view did not list any mail (or says unavailable)' });
      await browser.pause(800);
      await browser.execute(() => document.querySelector('[data-testid="email-row"]')?.click());
      await expectState((s) => !s.viewerEmpty, 'no message open in the Needs reply view');
    });

    // ── Inbox zero: one designer's mail, in a view, out of the inbox ──────
    //
    // The article's whole argument is the pair `designer-inbox-before` and
    // `designer-inbox-after`, both All Inboxes. Isla writes to all three demo
    // accounts, so the view needs ONE thing: her address. It runs before
    // Archive & delete below, which really empties the mock server.
    const DESIGNER = 'isla@oakandlinen.example';
    const DESIGNER_VIEW = MARKERS.designerView;
    const DESIGNER_ROW = 'Isla Whitcombe';
    const listHas = (needle) => browser.execute((n) =>
      [...document.querySelectorAll('[data-testid="email-row"]')].some((r) => (r.innerText || '').includes(n)), needle);

    const openAllInboxes = async () => {
      await resetToInbox();
      await closeSettings();
      await browser.pause(500);
      if (!(await clickTestId('all-inboxes-btn'))) throw new Error('All Inboxes button not found');
      await expectState((s) => s.rows > 0 && s.text.includes(L('sidebar.allInboxes')), 'unified inbox did not load', 30000);
      await browser.pause(1200);
    };

    await step('designer-inbox-before', async () => {
      await openAllInboxes();
      await browser.waitUntil(() => listHas(DESIGNER_ROW),
        { timeout: 30000, interval: 500, timeoutMsg: 'the designer\'s mail is not in All Inboxes' });
      await browser.execute((n) => {
        const row = [...document.querySelectorAll('[data-testid="email-row"]')].find((r) => (r.innerText || '').includes(n));
        row?.scrollIntoView({ behavior: 'instant', block: 'center' });
      }, DESIGNER_ROW);
    });

    await step('designer-view-editor', async () => {
      await resetToInbox();
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('views.section'), '[data-testid="settings-page"] button'))) throw new Error('views tab not found');
      await expectState((s) => s.settings && s.settingsPage === 'views', 'views tab did not open');
      // Three views of your own are free; make room if a run left one behind.
      if (!(await browser.execute((name) => document.body.innerText.includes(name), DESIGNER_VIEW))) {
        if (!(await clickTestId('views-new'))) throw new Error('new view button not found');
        await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="view-editor-form"]')),
          { timeout: 8000, interval: 300, timeoutMsg: 'view editor did not open' });
        await setField('view-name', DESIGNER_VIEW);
        if (!(await clickTestId('view-icon-inbox'))) throw new Error('view icon not found');
        // The only filter: her address, typed into Sender.
        if (!(await browser.execute((address) => {
          const host = document.querySelector('[data-testid="view-sender"]');
          const input = host?.matches('input') ? host : host?.querySelector('input');
          if (!input) return false;
          input.focus();
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, address);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          return true;
        }, DESIGNER))) throw new Error('sender field not found');
        await browser.pause(1500);
        await browser.waitUntil(() => browser.execute(() =>
          !!document.querySelector('[data-testid="view-preview-rows"]')),
        { timeout: 30000, interval: 500, timeoutMsg: 'the view preview found no designer mail' });
      }
      // Sender sits below the fold: tag its field for the close-up and bring it on screen.
      if (!(await browser.execute(() => {
        const field = document.getElementById('view-sender')?.closest('.view-query-entry')?.parentElement;
        if (!field) return false;
        field.setAttribute('data-testid', 'designer-sender-field');
        field.scrollIntoView({ behavior: 'instant', block: 'center' });
        return true;
      }))) throw new Error('sender field not found for the close-up');
      await expectState((s) => s.text.includes(DESIGNER), 'the address is not on screen in the editor');
    });

    await step('designer-view-list', async () => {
      if (await browser.execute(() => !!document.querySelector('[data-testid="view-editor-form"]'))) {
        if (!(await browser.execute(() => {
          const btn = document.querySelector('[data-testid="view-editor-form"] button[type="submit"]');
          if (!btn || btn.offsetHeight === 0) return false;
          btn.click();
          return true;
        }))) throw new Error('view save button not found');
        await expectState((s) => s.settingsPage === 'views' && s.text.includes(DESIGNER_VIEW), 'the designer view was not saved');
      }
      await closeSettings();
      await browser.pause(600);
      await openAllInboxes();
      await browser.execute(() => {
        const fold = document.querySelector('[data-testid="views-fold"]');
        if (fold && fold.getAttribute('aria-expanded') === 'false') fold.click();
      });
      await browser.pause(400);
      if (!(await browser.execute((name) => {
        const row = [...document.querySelectorAll('[data-testid^="view-row-"]')]
          .find((r) => r.offsetHeight > 0 && (r.innerText || '').includes(name));
        if (!row) return false;
        row.click();
        return true;
      }, DESIGNER_VIEW))) throw new Error('the designer view row is not in the sidebar');
      await browser.waitUntil(() => browser.execute((n) =>
        !document.querySelector('[data-testid="views-unavailable"]')
        && [...document.querySelectorAll('[data-testid="email-row"]')].some((r) => (r.innerText || '').includes(n)), DESIGNER_ROW),
      { timeout: 60000, interval: 500, timeoutMsg: 'the designer view listed none of her mail' });
      await browser.pause(800);
      // The search bar must not stand open over the list.
      await browser.execute(() => {
        const input = document.querySelector('[data-testid="mail-search-input"]');
        if (input && input.offsetHeight > 0) document.querySelector('[data-testid="mail-search-toggle"]')?.click();
      });
      await browser.pause(500);
      await browser.execute(() => document.querySelector('[data-testid="email-row"]')?.click());
      await expectState((s) => !s.viewerEmpty, 'no message open in the designer view');
    });

    await step('designer-hide-picker', async () => {
      await openAllInboxes();
      if (!(await clickTestId('hide-view-mail-config'))) throw new Error('Hide view mail control not found');
      await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="hide-view-mail-modal"]')),
        { timeout: 8000, interval: 200, timeoutMsg: 'the Hide view mail picker did not open' });
      await browser.pause(800);
      // Only her view: the starters (Needs reply, Starred, Attachments) stay in the inbox.
      if (!(await browser.execute((name) => {
        const pick = [...document.querySelectorAll('[data-testid="hide-view-mail-pick"]')]
          .find((b) => (b.innerText || '').includes(name));
        if (!pick) return false;
        if (pick.getAttribute('aria-pressed') !== 'true') pick.click();
        return true;
      }, DESIGNER_VIEW))) throw new Error('the designer view is not offered in the picker');
      await browser.pause(800);
    });

    await step('designer-inbox-after', async () => {
      if (!(await clickTestId('hide-view-mail-ok'))) throw new Error('picker OK not clickable');
      await browser.waitUntil(() => browser.execute(() => !document.querySelector('[data-testid="hide-view-mail-modal"]')),
        { timeout: 8000, interval: 200, timeoutMsg: 'the picker did not close' });
      await browser.waitUntil(() => browser.execute(() =>
        document.querySelector('[data-testid="hide-view-mail-toggle"]')?.getAttribute('aria-pressed') === 'true'),
      { timeout: 15000, interval: 300, timeoutMsg: 'Hide view mail did not switch on' });
      await browser.waitUntil(async () => !(await listHas(DESIGNER_ROW)),
        { timeout: 30000, interval: 500, timeoutMsg: 'the designer\'s mail is still in All Inboxes' });
      await browser.pause(1200);
    });

    // Leave the toggle off so the shots after this one see the full inbox again.
    await browser.execute(() => document.querySelector('[data-testid="hide-view-mail-toggle"]')?.click());
    await browser.pause(600);


    await step('archive-delete-choose', async () => {
      await resetToInbox();
      await openWorkInbox();
      await browser.pause(600);
      if (!(await openBulkModal(L('workspace.selectMessages')))) throw new Error('bulk modal did not open');
      await expectState(hasText(L('bulk.ops.bulkEmailOperations')), 'bulk modal step 1 not on screen');
      await clickByText(L('bulk.ops.last90Days'));
      await expectState(hasText(SELECTED_COUNT), 'range selection produced no count');
      await browser.pause(600);
      await clickByText(L('common.next'));
      await browser.pause(800);
      if (!(await clickTestId('bulk-action-archive_and_delete'))) throw new Error('archive & delete action not offered');
      await expectState((s) => s.bulkConfirm, 'archive & delete step not on screen');
    });

    await step('archive-delete-confirm', async () => {
      if (!(await clickTestId('bulk-step2-confirm'))) throw new Error('confirm not clickable');
      await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="bulk-delete-confirm"]')),
        { timeout: 8000, interval: 200, timeoutMsg: 'archive & delete confirmation did not open' });
    });

    await step('archive-delete-progress', async () => {
      if (!(await clickTestId('bulk-delete-confirm'))) throw new Error('final confirm not clickable');
      await expectState((s) => IN_FLIGHT.some((phase) => s.text.includes(phase))
        && !s.text.includes(L('bulk.progress.operationComplete')), 'no in-flight progress UI', 30000);
    }, 150);

    await step('archive-delete-success', async () => {
      await expectState((s) => s.text.includes(L('bulk.progress.operationComplete')), 'archive & delete never completed', 240000);
    });

    await step('archive-delete-vault', async () => {
      // The finished bubble's own X; left up it covers the vault list.
      await browser.execute((done) => {
        for (const el of document.querySelectorAll('*')) {
          if (el.children.length === 0 && (el.textContent || '').trim() === done) {
            let box = el.parentElement;
            for (let i = 0; i < 4 && box; i++, box = box.parentElement) {
              const x = [...box.querySelectorAll('button')].find((b) => b.offsetHeight > 0);
              if (x) { x.click(); return; }
            }
          }
        }
      }, L('bulk.progress.operationComplete'));
      await resetToInbox();
      await browser.pause(600);
      if (!(await clickByTitle(L('workspace.sourceHint.local')))) throw new Error('vault view mode not found');
      await expectState((s) => s.rows > 0, 'vault view has no rows after archive & delete');
      await expectState((s) => !s.text.includes(L('bulk.progress.operationComplete')), 'the finished bubble is still over the vault list');
      await browser.pause(1500);
    });

    // ── Old mail, answered in place (blog: best MailStore alternative) ────
    // A 2012 message that lives in Archive: found by search, opened, answered
    // without leaving the app. Two shots, one flow.
    await step('old-mail-found', async () => {
      await resetToInbox();
      await openWorkInbox();
      await browser.execute(() => {
        document.querySelector('[data-testid="folder-row"][data-path="Archive"]')?.click();
      });
      await browser.pause(1500);
      await clickRow('Unit 4 lease');
      await expectState((s) => !s.viewerEmpty && s.text.includes('Hollis Quayle'), 'the 2012 lease message did not open');
    });

    await step('old-mail-reply', async () => {
      const reply = L('emailActionBar.reply');
      const opened = (await clickByTitle(reply)) || (await clickByText(reply, '.email-action-button, button'));
      if (!opened) await pressKey('r');
      await expectState((s) => s.compose && !s.mailDialog, 'reply did not open');
      await typeInBody('Hollis,');
      await pressInBody('Enter');
      await typeInBody('Signed and scanned. The three-year renewal is fine. Can you confirm the deposit is still held in the separate account?');
      await pressInBody('Enter');
      await typeInBody('Rowan');
      await browser.pause(800);
    });

    await step('final-inbox', async () => {
      await pressKey('Escape');
      await resetToInbox();
      // Same reason as premium-export-image: without this the closing shot is
      // whatever unified view the run happened to end in.
      await openWorkInbox();
      await expectState((s) => s.rows > 0 && !s.settings, 'did not land back on the inbox');
    });
  });

  // ── Account groups (SHOTS_GROUPS=1) ─────────────────────────────────────
  // Seven accounts in three sidebar groups (Private, Work, Testing). The
  // groups, their colours, emoji and folded state are seeded settings; every
  // step below sets the fold state it photographs itself, so any one of them
  // runs alone under SHOTS_ONLY.
  (GROUPS ? it : it.skip)('captures the account groups set', async function () {
    const PRIVATE = GROUP_DEFS.private.name;
    const WORK = GROUP_DEFS.work.name;
    const TESTING = GROUP_DEFS.testing.name;
    const ALL = [PRIVATE, WORK, TESTING];
    const emailsOf = (key) => GROUP_ACCOUNTS.filter((a) => a.group === key).map((a) => a.email);

    /** Each visible sidebar group row: its name, whether it is unfolded, its unread badge. */
    const groupRows = () => browser.execute(() => [...document.querySelectorAll('.sidebar-group-row')]
      .filter((row) => row.offsetHeight > 0)
      .map((row) => ({
        name: (row.querySelector('.sidebar-group-label')?.textContent || '').trim(),
        expanded: row.querySelector('[data-testid="group-toggle"]')?.getAttribute('aria-expanded') === 'true',
        selected: row.classList.contains('sidebar-account-selected'),
        unread: Number((row.querySelector('.sidebar-unread-count')?.textContent || '0').replace(/\D/g, '')),
      })));

    /** Which of `emails` have a visible account row in the sidebar. */
    const visibleAccounts = (emails) => browser.execute((list) => list.filter((mail) =>
      [...document.querySelectorAll(`.sidebar-account-open[aria-label*="${mail}"]`)].some((el) => el.offsetHeight > 0)), emails);

    /** Fold or unfold each named group through its own chevron, then wait for the sidebar to agree. */
    async function setFolds(wanted) {
      await browser.execute((want) => {
        for (const row of document.querySelectorAll('.sidebar-group-row')) {
          if (row.offsetHeight === 0) continue;
          const name = (row.querySelector('.sidebar-group-label')?.textContent || '').trim();
          const toggle = row.querySelector('[data-testid="group-toggle"]');
          if (!(name in want) || !toggle) continue;
          if ((toggle.getAttribute('aria-expanded') === 'true') !== want[name]) toggle.click();
        }
      }, wanted);
      let last = [];
      await browser.waitUntil(async () => {
        last = await groupRows();
        return Object.entries(wanted).every(([name, open]) => last.some((r) => r.name === name && r.expanded === open));
      }, { timeout: 8000, interval: 300 }).catch(() => {
        throw new Error(`group folds never became ${JSON.stringify(wanted)}; saw ${JSON.stringify(last)}`);
      });
      await browser.pause(400);
    }

    /** Every folded group shows an unread badge once its accounts have synced. */
    async function waitFoldedUnread(names) {
      let last = [];
      await browser.waitUntil(async () => {
        last = await groupRows();
        return names.every((n) => last.some((r) => r.name === n && !r.expanded && r.unread === EXPECTED[n]));
      }, { timeout: 60000, interval: 500 }).catch(() => {
        throw new Error(`folded groups never showed ${JSON.stringify(EXPECTED)}; saw ${JSON.stringify(last)}`);
      });
      console.log('[groups] rows', JSON.stringify(last));
      return last;
    }

    async function openGroupInbox(name) {
      const ok = await browser.execute((n) => {
        for (const row of document.querySelectorAll('.sidebar-group-row')) {
          if (row.offsetHeight === 0) continue;
          if ((row.querySelector('.sidebar-group-label')?.textContent || '').trim() !== n) continue;
          row.querySelector('.sidebar-group-open')?.click();
          return true;
        }
        return false;
      }, name);
      if (!ok) throw new Error(`group row "${name}" not found`);
    }

    /** Open a message that is already read, so the badges being photographed stay as asserted. */
    async function openRead(needle) {
      await clickRow(needle);
      await expectState((s) => !s.viewerEmpty, `message "${needle}" did not open`);
      // The reader's action bar can still say "Mark read" for a beat after the
      // message opens, until its flags arrive. Wait for "Mark unread".
      const unreadLabel = L('emailActionBar.markUnread');
      await browser.waitUntil(() => browser.execute((label) => {
        return (document.body.innerText || '').includes(label);
      }, unreadLabel), { timeout: 10000, interval: 300 })
        .catch(() => console.log(`[groups] reader never showed "${L('emailActionBar.markUnread')}" for "${needle}"`));
    }

    /** A clean main window: no Settings, no compose, no popover. */
    async function home() {
      await resetToInbox();
      await closeSettings();
      await browser.pause(400);
    }

    async function openAllInboxes() {
      if (!(await clickTestId('all-inboxes-btn'))) throw new Error('All Inboxes button not found');
      await expectState((s) => s.rows > 0 && s.listTitle === L('sidebar.allInboxes'), 'All Inboxes did not load', 60000);
      await browser.pause(800);
    }

    // What each account's INBOX holds unread, straight from the demo data, and
    // so what each folded group's badge must say.
    const unreadOf = (account) => account.scenario().state.mailboxes
      .find((m) => m.name === 'INBOX').messages.filter((m) => !m.flags.includes('\\Seen')).length;
    const EXPECTED = Object.fromEntries(Object.keys(GROUP_DEFS).map((key) => [GROUP_DEFS[key].name,
      GROUP_ACCOUNTS.filter((a) => a.group === key).reduce((sum, a) => sum + unreadOf(a), 0)]));
    const expectedOf = Object.fromEntries(GROUP_ACCOUNTS.map((a) => [a.id, unreadOf(a)]));
    const missingCounts = () => browser.execute((want) => {
      const unread = window.__SETTINGS_STORE__?.getState().unreadPerAccount || {};
      return Object.keys(want).filter((id) => unread[id] !== want[id]);
    }, expectedOf);

    // Seven accounts sync in the background, and on some passes an account's
    // mail was listed while its unread count never arrived: a folded group then
    // showed 1 where its accounts hold 4. Opening an account's inbox counts it,
    // so any account still missing after a while is opened once.
    let missing = [];
    await browser.waitUntil(async () => (missing = await missingCounts()).length === 0,
      { timeout: 45000, interval: 1000 }).catch(() => {});
    if (missing.length) {
      console.log(`[groups] opening ${missing.length} account(s) whose unread count is missing`);
      await setFolds(Object.fromEntries(ALL.map((n) => [n, true])));
      for (const id of missing) {
        const email = GROUP_ACCOUNTS.find((a) => a.id === id).email;
        await browser.execute((mail) => {
          document.querySelector(`.sidebar-account-open[aria-label*="${mail}"]`)?.click();
        }, email);
        await browser.pause(1500);
      }
      await browser.waitUntil(async () => (missing = await missingCounts()).length === 0,
        { timeout: 60000, interval: 1000 }).catch(() => {});
    }
    console.log(missing.length ? `[groups] unread still off for ${missing}` : '[groups] every account reports its unread count');

    await step('groups-sidebar-folded', async () => {
      await home();
      await setFolds({ [PRIVATE]: false, [WORK]: false, [TESTING]: false });
      await openAllInboxes();
      await setFolds({ [PRIVATE]: false, [WORK]: false, [TESTING]: false });
      const rows = await waitFoldedUnread(ALL);
      const counts = ALL.map((n) => rows.find((r) => r.name === n).unread);
      if (new Set(counts).size !== counts.length) throw new Error(`group unread counts are not distinct: ${counts}`);
      const leaked = await visibleAccounts(GROUP_ACCOUNTS.map((a) => a.email));
      if (leaked.length) throw new Error(`folded groups still list accounts: ${leaked}`);
      await openRead(GROUP_MARKERS.private);
    });

    await step('groups-sidebar-open', async () => {
      await home();
      await setFolds({ [PRIVATE]: false, [WORK]: true, [TESTING]: false });
      const work = emailsOf('work');
      await browser.execute((mail) => {
        document.querySelector(`.sidebar-account-open[aria-label*="${mail}"]`)?.click();
      }, work[0]);
      await browser.pause(900);
      // Folder rows (old sidebar) or the Inbox chip of the folder tabs over the
      // list (the new-install sidebar): whichever this layout draws.
      await browser.execute((inbox) => {
        const row = document.querySelector('[data-testid="folder-row"][data-path="INBOX"]');
        if (row) { row.click(); return; }
        const chip = [...document.querySelectorAll('[data-testid="folder-tabs"] .folder-tab')]
          .find((b) => (b.textContent || '').trim().startsWith(inbox));
        if (chip && chip.getAttribute('aria-current') !== 'true') chip.click();
      }, L('sidebar.inbox'));
      await browser.pause(900);
      await setFolds({ [PRIVATE]: false, [WORK]: true, [TESTING]: false });
      await waitFoldedUnread([PRIVATE, TESTING]);
      const shown = await visibleAccounts(GROUP_ACCOUNTS.map((a) => a.email));
      if (shown.sort().join() !== [...work].sort().join()) throw new Error(`sidebar lists ${shown}, expected only ${work}`);
      await expectState((s) => s.rows > 0 && s.text.includes(GROUP_MARKERS.work), 'work account inbox did not open', 30000);
      await openRead(GROUP_MARKERS.work);
    });

    await step('groups-inbox', async () => {
      await home();
      await setFolds({ [PRIVATE]: false, [WORK]: true, [TESTING]: false });
      await openGroupInbox(WORK);
      await expectState((s) => s.listTitle === WORK && s.rows > 0 && s.text.includes(GROUP_MARKERS.work),
        'Work group inbox did not load', 30000);
      // Both work accounts' mail is in the list, and nothing from the other groups.
      await browser.waitUntil(() => browser.execute((studio, billing) => {
        const text = [...document.querySelectorAll('[data-testid="email-row"]')].map((r) => r.innerText).join('\n');
        return text.includes(studio) && text.includes(billing);
      }, GROUP_MARKERS.work, GROUP_MARKERS.workBilling), { timeout: 20000, interval: 400,
        timeoutMsg: 'Work group inbox does not list both work accounts' });
      if (await browser.execute((t) => {
        return [...document.querySelectorAll('[data-testid="email-row"]')]
          .some((r) => (r.innerText || '').includes(t));
      }, GROUP_MARKERS.testing)) {
        throw new Error('Work group inbox lists a Testing message');
      }
      const rows = await groupRows();
      if (!rows.find((r) => r.name === WORK)?.selected) throw new Error(`Work group row is not selected: ${JSON.stringify(rows)}`);
      await openRead(GROUP_MARKERS.work);
    });

    await step('groups-settings', async () => {
      await home();
      await openSettings();
      await browser.pause(500);
      if (!(await clickByText(L('settings.tab.accounts'), '[data-testid="settings-page"] button'))) throw new Error('Accounts tab not found');
      await expectState((s) => s.settings && s.settingsPage === 'accounts', 'Accounts settings did not open');
      if (!(await clickByText(L('settings.groups.tabGroups'), '[role="tab"]'))) throw new Error('Groups tab not found');
      await browser.waitUntil(() => browser.execute((names) => {
        const page = document.querySelector('.account-settings-page[data-view="groups"]');
        if (!page) return false;
        const rows = [...page.querySelectorAll('.groups-row:not(.groups-row-draft)')].map((r) => r.getAttribute('aria-label'));
        return names.every((n) => rows.includes(n))
          && page.querySelectorAll('.groups-member[aria-pressed="true"]').length >= 7;
      }, ALL), { timeout: 10000, interval: 300, timeoutMsg: 'Groups page does not show all three groups with their members' });
      await browser.execute(() => { const c = document.querySelector('[data-testid="settings-content"]'); if (c) c.scrollTop = 0; });
      // Settings focuses its search field on open; the ring would ride into the shot.
      await browser.execute(() => document.activeElement?.blur?.());
    });

    await step('groups-account-picker', async () => {
      await home();
      await openGroupInbox(WORK);
      await expectState((s) => s.listTitle === WORK, 'Work group inbox did not open');
      if (!(await clickByText(L('sidebar.compose')))) await pressKey('c');
      await expectState((s) => s.compose && !s.mailDialog, 'compose did not open');
      await browser.pause(600);
      if (!(await clickTestId('compose-from'))) throw new Error('From picker not found');
      await browser.waitUntil(() => browser.execute((names) => {
        const list = document.querySelector('[data-email-selector-list="compose-from"]');
        if (!list || list.offsetHeight === 0) return false;
        const groups = [...list.querySelectorAll('[data-email-group]')].map((g) => (g.textContent || '').trim());
        return names.every((n) => groups.some((g) => g.includes(n))) && list.querySelectorAll('[role="option"]').length >= 7;
      }, ALL), { timeout: 8000, interval: 300, timeoutMsg: 'From picker did not list the three groups' });
      // The list caps itself at 360px and the seventh account (QA throwaway)
      // sits below that fold. Lift the cap for the shot so every account in
      // all three groups is in frame.
      await browser.execute(() => {
        const list = document.querySelector('[data-email-selector-list="compose-from"]');
        if (list) { list.style.maxHeight = 'none'; list.scrollTop = 0; }
      });
      await browser.waitUntil(() => browser.execute(() => {
        const list = document.querySelector('[data-email-selector-list="compose-from"]');
        const opts = list ? [...list.querySelectorAll('[role="option"]')] : [];
        const box = list?.getBoundingClientRect();
        return opts.length >= 7 && opts.every((o) => {
          const r = o.getBoundingClientRect();
          return r.top >= box.top - 1 && r.bottom <= box.bottom + 1 && r.bottom <= window.innerHeight;
        });
      }), { timeout: 5000, interval: 200, timeoutMsg: 'From picker still hides an account below its fold' });
      await browser.pause(300);
    });

    await step('groups-all-inboxes', async () => {
      await home();
      await setFolds({ [PRIVATE]: true, [WORK]: true, [TESTING]: true });
      await openAllInboxes();
      await setFolds({ [PRIVATE]: true, [WORK]: true, [TESTING]: true });
      const shown = await visibleAccounts(GROUP_ACCOUNTS.map((a) => a.email));
      if (shown.length !== GROUP_ACCOUNTS.length) throw new Error(`sidebar lists ${shown.length} of ${GROUP_ACCOUNTS.length} accounts`);
      await openRead(GROUP_MARKERS.private);
    });
  });
});
