/**
 * E2E: Blitz parity harness (plan B, see the plan doc for the contract).
 *
 * Renders each corpus message (tests/fixtures/blitz-corpus/manifest.json) in
 * the reader twice, once with the iframe renderer ('web') and once with
 * Blitz. It then compares every element by parity id: computed colours,
 * font size and weight, box rect, and line count. The rules and tolerances
 * live in src/features/blitz/parity/compare.js, which has its own vitest.
 *
 * The iframe side runs assignParityIds' own source inside the webview. The
 * Blitz side reads ids the pre-pass stamped (window.__MV_PARITY__) and calls
 * render.inspect.
 *
 * Dark: Dark Reader stays on its fallback sheet until the frame reports
 * visible, so forceDarkReaderPass is copied from connected-html-render.
 *
 * Opt-in: it skips unless MV_PARITY=1 (src-render/tools/parity-job.sh sets
 * it), so the connected-ci battery is unaffected. It also skips when the
 * build has no Blitz module, and loads the module's files only after that
 * check.
 *
 * Two matrices share the report. 'surfaces matrix' (plan D Task 13) runs first: for
 * each fixture and each body surface it mounts the surface's own srcdoc in a probe
 * iframe at the surface's natural width and compares it, per element, with the real
 * pre-pass output of what that surface hands Blitz (render.open + render.inspect).
 * 'reader matrix' is plan B's, through the real reader. MV_PARITY_MATRIX=reader|surfaces
 * runs one of them (the default is both); report.json counts both.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ImapFlow } from 'imapflow';
import { PNG } from 'pngjs';
import { waitForApp, waitForEmails, switchToFolder, reloadApp, expecting, installFont } from './helpers.js';
import { MOCK_PASSWORD } from './mockImap.js';
import { windowId } from '../../scripts/screenshots/capture.js';
import { raiseWindow } from '../../scripts/screenshots/window.js';
// Loaded in before() (see there): src/features/blitz/parity/{parityIds,compare,report}.js
let assignParityIds;
let clusterLineCount;
let compareFixture;
let caseSummary;
let failedCase;
let reportTotals;
let unknownFixtureIds;
let FRAME_SCRIPT;
let PROBE_SCRIPT;

const REPO = resolve(import.meta.dirname, '../..');
const CORPUS = join(REPO, 'tests/fixtures/blitz-corpus');
const MANIFEST = JSON.parse(readFileSync(join(CORPUS, 'manifest.json'), 'utf8'));
const KNOWN = JSON.parse(readFileSync(join(CORPUS, 'known-diffs.json'), 'utf8'));
const YODA = 'yoda@mock.test';
const YODA_SERVER = 2; // MOCK_ACCOUNTS order: luke, vader, yoda (same as connected-blitz-reader)
const FOLDER = 'BlitzCorpus';
const subjectOf = (id) => `Blitz corpus [${id}]`;
const list = (v, d) => (v || d).split(',').map((s) => s.trim()).filter(Boolean);
const MODES = list(process.env.MV_PARITY_MODES, 'light');
const WIDTHS = list(process.env.MV_PARITY_WIDTHS, 'wide,375').map((w) => (w === '375' ? 375 : w));
const ONLY = list(process.env.MV_PARITY_ONLY, '');
const FIXTURES = MANIFEST.fixtures.filter((f) => !ONLY.length || ONLY.includes(f.id));
const SHOTS = process.env.MV_PARITY_SHOTS === '1';
const MATRIX = process.env.MV_PARITY_MATRIX || 'both';
// The surfaces matrix: one case per fixture, mode and body surface (label = surface[-variant]-width). Preview is
// light-only (its frame never runs Dark Reader) and so is the whole export card; the bubble's dark is CSS only.
const SURFACE_PLAN = {
  light: ['thread-680', 'fullView-1200', 'original-640', 'popout-800', 'exportBody-820', 'exportHead-820', 'exportCard-820', 'preview-600', 'bubble-received-300', 'bubble-sent-300'],
  dark: ['thread-680', 'fullView-1200', 'original-640', 'popout-800', 'exportBody-820', 'exportHead-820', 'bubble-received-300', 'bubble-sent-300'],
};
// The surfaces whose iframe runs Dark Reader in dark.
const DR_SURFACES = new Set(['thread', 'fullView', 'original', 'popout', 'exportBody']);
const PROBE = '#mv-parity-probe iframe';
const SHOT_MAX_CSS_HEIGHT = Number(process.env.MV_PARITY_SHOT_H) || 840;
const READER_CASES = MATRIX === 'surfaces' ? 0 : MODES.length * WIDTHS.length * FIXTURES.length;
const SURFACE_CASES = MATRIX === 'reader' ? 0 : FIXTURES.length * MODES.reduce((n, m) => n + (SURFACE_PLAN[m] || []).length, 0);
const EXPECTED_CASES = READER_CASES + SURFACE_CASES;

// The catalogue families a fixture is drawn in, as the reader picks them
// (utils/mailFonts.js mailFontFamilies: the first family of each font-family /
// font declaration and <font face>, catalogue spelling). The app registers the
// installed ones in the frame after load (fontService attachMailFonts), so the
// matrix installs them first and measures the frame only once they are in. Read from the raw fixture: that
// module imports JSON, which the node runner cannot load.
const CATALOGUE = new Map(JSON.parse(readFileSync(join(REPO, 'src/data/googleFonts.json'), 'utf8')).families.map((f) => [f.family.toLowerCase(), f.family]));
function mailFontsOf(html) {
  const found = [];
  const first = (list) => {
    const v = list.replace(/\s*!\s*important\s*$/i, '').trim();
    const q = v.match(/^(["'])(.*?)\1/);
    return (q ? q[2] : v.split(',')[0]).trim().replace(/\s+/g, ' ');
  };
  const names = [
    // A double-quoted first family, or the list up to the end of the declaration
    // (or of the style attribute that holds it).
    ...[...html.matchAll(/(?:^|[^-\w])font-family\s*:\s*(?:"([^"]*)"|([^;{}"]*))/gi)].map((m) => (m[1] !== undefined ? m[1].trim() : first(m[2]))),
    ...[...html.matchAll(/<font\b[^>]*\sface\s*=\s*["']([^"']*)/gi)].map((m) => first(m[1])),
  ];
  for (const n of names) {
    const family = CATALOGUE.get(n.toLowerCase());
    if (family && !found.includes(family)) found.push(family);
  }
  return found;
}
const NARROW_CSS = 'div:has(> iframe[sandbox]), div:has(> [data-mv-parity-doc]) { width: 375px !important; max-width: 375px !important; flex: none !important; }';

const rpc = (method, params) => browser.executeAsync((m, p, done) => {
  window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: m, params: p })
    .then(done).catch((e) => done({ __error: String((e && e.message) || e) }));
}, method, params);

function corpusMessage(f, i) {
  const html = readFileSync(join(CORPUS, f.file), 'utf8');
  const b64 = Buffer.from(html, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  return Buffer.from([
    'From: Blitz Corpus <corpus@mock.test>',
    `To: ${YODA}`,
    `Subject: ${subjectOf(f.id)}`,
    `Date: ${new Date(Date.UTC(2026, 9, 1, 12, 0, i)).toUTCString()}`,
    `Message-ID: <blitz-corpus-${f.id.replace(/[^a-z0-9]+/gi, '-')}@mock.test>`,
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="MvCorpus"',
    '',
    '--MvCorpus',
    'Content-Type: text/plain; charset=utf-8',
    '',
    `Blitz corpus ${f.id}`,
    '',
    '--MvCorpus',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64,
    '',
    '--MvCorpus--',
    '',
  ].join('\r\n'));
}

async function withYoda(fn) {
  const { host, port } = browser.mockImap[YODA_SERVER];
  const client = new ImapFlow({ host, port, secure: false, auth: { user: YODA, pass: MOCK_PASSWORD }, logger: false });
  await client.connect();
  try { return await fn(client); } finally { await client.logout(); }
}

/** Click the row for `subject`, scrolling the virtualised list until it renders. */
async function openFixture(id) {
  const subject = subjectOf(id);
  const clicked = await browser.executeAsync((s, done) => {
    const find = () => [...document.querySelectorAll('[data-testid="email-row"]')]
      .find((r) => (r.textContent || '').includes(s) && r.offsetHeight > 0);
    const first = document.querySelector('[data-testid="email-row"]');
    let scroller = first && first.parentElement;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
    if (scroller) scroller.scrollTop = 0;
    let tries = 0;
    const step = () => {
      const row = find();
      if (row) { row.click(); done(true); return; }
      if (!scroller || ++tries > 40) { done(false); return; }
      scroller.scrollTop += Math.max(100, scroller.clientHeight - 60);
      setTimeout(step, 120);
    };
    step();
  }, subject);
  expecting(`row for ${id}`, () => expect(clicked).toBe(true));
}

const setRenderer = (m) => browser.execute((mode) => window.__SETTINGS_STORE__.getState().setEmailRenderer(mode), m);
const frameTheme = () => browser.execute(() => document.querySelector('iframe[sandbox]')?.contentDocument?.documentElement?.getAttribute('data-mv-theme') || null);

/** Set the reading pane's Light/Dark theme (the toggle from connected-html-render). */
async function setEmailTheme(want) {
  await browser.waitUntil(async () => (await frameTheme()) !== null, { timeout: 20_000, interval: 250, timeoutMsg: 'iframe never loaded' });
  if ((await frameTheme()) === want) return;
  const clicked = await browser.execute((label) => {
    for (const b of document.querySelectorAll('button')) {
      if ((b.textContent || '').trim() === label || b.getAttribute('aria-label') === label) { b.click(); return true; }
    }
    return false;
  }, want === 'light' ? 'Light' : 'Dark');
  expect(clicked).toBe(true);
  await browser.waitUntil(async () => (await frameTheme()) === want, { timeout: 15_000, interval: 250, timeoutMsg: `frame never re-rendered as ${want}` });
}

/** Copied from connected-html-render: make DR leave its fallback sheet. */
async function forceDarkReaderPass(sel = 'iframe[sandbox]') {
  await browser.execute((sel) => {
    const win = document.querySelector(sel)?.contentWindow;
    if (!win) return;
    const doc = win.document;
    Object.defineProperty(doc, 'hidden', { get: () => false, configurable: true });
    Object.defineProperty(doc, 'visibilityState', { get: () => 'visible', configurable: true });
    doc.dispatchEvent(new win.Event('visibilitychange'));
  }, sel);
  await browser.waitUntil(() => browser.execute((sel) => {
    const fb = document.querySelector(sel)?.contentDocument?.querySelector('.darkreader--fallback');
    return !!fb && fb.textContent.length === 0;
  }, sel), { timeout: 20_000, interval: 250, timeoutMsg: 'Dark Reader never got past its fallback sheet' });
  await browser.pause(500); // DR's async image analysis of data: backgrounds
}

/**
 * Wait for the frame to show a finished document of the fixture just opened (its
 * subject is checked by assertOpened; a frame still loading is not it), then for the
 * mail fonts the reader registers after load: every family in `families` has a loaded
 * face, and nothing is still loading. The wait is retried once with a longer budget; if
 * the fonts still are not in, the result is 'timeout' and the case must fail: the frame
 * would be measured in a fallback font that Blitz, which loads no mail web fonts yet
 * (plan C), always agrees with. `document.fonts.ready` has its own timeout too.
 */
async function settleFrame(families) {
  await browser.waitUntil(() => browser.execute(() => {
    const d = document.querySelector('iframe[sandbox]')?.contentDocument;
    return !!d?.body && !document.querySelector('[data-testid="email-body-loading"]');
  }), { timeout: 20_000, interval: 250, timeoutMsg: 'the frame never showed a new document' });
  let fonts = 'none';
  if (families.length) {
    const loaded = (timeout) => browser.waitUntil(() => browser.execute((want) => {
      const d = document.querySelector('iframe[sandbox]')?.contentDocument;
      if (!d?.fonts) return false;
      const faces = [...d.fonts];
      const norm = (f) => f.replace(/^["']|["']$/g, '');
      return faces.every((f) => f.status !== 'loading')
        && want.every((w) => faces.some((f) => norm(f.family) === w && f.status === 'loaded'));
    }, families), { timeout, interval: 250 }).then(() => true, () => false);
    fonts = (await loaded(20_000)) || (await loaded(60_000)) ? 'loaded' : 'timeout';
  }
  const ready = await browser.executeAsync((done) => {
    const d = document.querySelector('iframe[sandbox]')?.contentDocument;
    const timeout = new Promise((r) => setTimeout(() => r(false), 10_000));
    Promise.race([(d?.fonts?.ready || Promise.resolve()).then(() => true), timeout])
      .then((ok) => requestAnimationFrame(() => requestAnimationFrame(() => done(ok))));
  });
  return ready ? fonts : 'timeout';
}

/**
 * The probe frame (surfaces matrix) is finished: loaded, no web font still loading (a face the document itself
 * asks for; the probe registers none of the app's catalogue fonts), then two frames. A font wait is retried once
 * with a longer budget; if a face is still loading the result is 'timeout' and the case must fail.
 */
async function settleProbe(sel) {
  await browser.waitUntil(() => browser.execute((sel) => {
    const d = document.querySelector(sel)?.contentDocument;
    return !!d?.body && d.readyState === 'complete';
  }, sel), { timeout: 20_000, interval: 100, timeoutMsg: 'the probe frame never finished loading' });
  const idle = (timeout) => browser.waitUntil(() => browser.execute((sel) => {
    const d = document.querySelector(sel)?.contentDocument;
    return !d?.fonts || [...d.fonts].every((f) => f.status !== 'loading');
  }, sel), { timeout, interval: 250 }).then(() => true, () => false);
  const fonts = (await idle(20_000)) || (await idle(60_000)) ? 'loaded' : 'timeout';
  const ready = await browser.executeAsync((sel, done) => {
    const d = document.querySelector(sel)?.contentDocument;
    const timeout = new Promise((r) => setTimeout(() => r(false), 10_000));
    Promise.race([(d?.fonts?.ready || Promise.resolve()).then(() => true), timeout])
      .then((ok) => { const t = setTimeout(() => done(ok), 200); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); done(ok); })); });
  }, sel);
  return ready ? fonts : 'timeout';
}

/** The reader names the message it shows in its header, which both renderers share: a
 * measurement of anything but the fixture just opened (the previous case's message, which
 * the iframe remounts on when the renderer flips) must fail, not compare. */
async function assertOpened(id) {
  const want = subjectOf(id);
  let shown = '';
  await browser.waitUntil(async () => {
    shown = await browser.execute(() => document.querySelector('.email-reader h1')?.textContent || '');
    return shown.includes(want);
  }, { timeout: 15_000, interval: 250, timeoutMsg: `the reader never showed "${want}" (it shows "${shown}")` });
}

function collectFrame(assign, cluster, sel = 'iframe[sandbox]') {
  const iframe = document.querySelector(sel);
  const doc = iframe && iframe.contentDocument;
  if (!doc || !doc.body) return null;
  const win = doc.defaultView;
  const elements = assign(doc.body, false).map(({ el, id }) => {
    const cs = win.getComputedStyle(el);
    const rendered = el.getClientRects().length > 0;
    const r = el.getBoundingClientRect();
    const spans = [];
    const walker = doc.createTreeWalker(el, win.NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (!t.data.trim()) continue;
      const range = doc.createRange();
      range.selectNodeContents(t);
      for (const tr of range.getClientRects()) if (tr.height > 0) spans.push({ top: tr.top + win.scrollY, bottom: tr.bottom + win.scrollY });
    }
    return {
      mvId: id, tag: el.localName, rendered,
      rect: rendered ? { x: r.left + win.scrollX, y: r.top + win.scrollY, w: r.width, h: r.height } : null,
      color: cs.color, backgroundColor: cs.backgroundColor,
      borderTopColor: cs.borderTopColor, borderRightColor: cs.borderRightColor,
      borderBottomColor: cs.borderBottomColor, borderLeftColor: cs.borderLeftColor,
      borderTopWidth: cs.borderTopWidth, borderRightWidth: cs.borderRightWidth,
      borderBottomWidth: cs.borderBottomWidth, borderLeftWidth: cs.borderLeftWidth,
      fontSize: cs.fontSize, fontWeight: cs.fontWeight, fontFamily: cs.fontFamily,
      lineCount: spans.length ? cluster(spans) : null,
    };
  });
  const fb = doc.querySelector('.darkreader--fallback');
  return {
    width: doc.documentElement.clientWidth,
    iframeWidth: iframe.getBoundingClientRect().width,
    dpr: window.devicePixelRatio,
    ua: win.navigator.userAgent,
    drFallbackActive: !!fb && fb.textContent.length > 0,
    folds: doc.querySelectorAll('[data-quote-folded]').length,
    elements,
  };
}

const blitzRoot = () => browser.execute(() => {
  const r = document.querySelector('[data-mv-parity-doc]');
  return r ? {
    docId: Number(r.getAttribute('data-mv-parity-doc')),
    width: Number(r.getAttribute('data-mv-parity-width')),
    rev: Number(r.getAttribute('data-mv-parity-rev')),
    theme: r.getAttribute('data-mv-parity-theme'),
  } : null;
});

async function setNarrow(on) {
  await browser.execute((css, enable) => {
    let s = document.getElementById('mv-parity-width');
    if (enable && !s) { s = document.createElement('style'); s.id = 'mv-parity-width'; s.textContent = css; document.head.appendChild(s); }
    if (!enable && s) s.remove();
  }, NARROW_CSS, on);
}

// ── screenshots (macOS screencapture of the live window; see visual-compose-squiggle) ──
function captureWindow(file) {
  execFileSync('screencapture', ['-x', '-o', '-t', 'png', '-l', windowId(), file]);
  return PNG.sync.read(readFileSync(file));
}

/** Full-height image of the element matching `selector`: scroll, capture, crop, stack. */
async function captureElement(selector, tmp) {
  const geo = () => browser.execute((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    let sc = el.parentElement;
    while (sc && !(sc.scrollHeight > sc.clientHeight && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
    const r = el.getBoundingClientRect();
    const v = sc ? sc.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    return { x: r.left, top: r.top, w: r.width, h: r.height, viewTop: Math.max(0, v.top), viewBottom: Math.min(window.innerHeight, v.bottom), innerH: window.innerHeight, dpr: window.devicePixelRatio };
  }, selector);
  await browser.execute((sel) => document.querySelector(sel)?.scrollIntoView({ block: 'start' }), selector);
  await browser.pause(300);
  let g = await geo();
  if (!g) return null;
  const out = new PNG({ width: Math.round(g.w * g.dpr), height: Math.round(g.h * g.dpr) });
  for (let pass = 0; pass < 60; pass++) {
    const img = captureWindow(`${tmp}-${pass}.png`);
    const chrome = img.height - Math.round(g.innerH * g.dpr); // title bar above the webview
    const visTop = Math.max(g.top, g.viewTop);
    const visBottom = Math.min(g.top + g.h, g.viewBottom);
    if (visBottom > visTop) {
      const sx = Math.round(g.x * g.dpr);
      const sy = chrome + Math.round(visTop * g.dpr);
      const dy = Math.round((visTop - g.top) * g.dpr);
      const rows = Math.min(Math.round((visBottom - visTop) * g.dpr), out.height - dy);
      PNG.bitblt(img, out, sx, sy, Math.min(out.width, img.width - sx), rows, 0, dy);
    }
    if (g.top + g.h <= g.viewBottom + 1) break;
    await browser.execute((sel, step) => {
      let sc = document.querySelector(sel)?.parentElement;
      while (sc && !(sc.scrollHeight > sc.clientHeight && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
      if (sc) sc.scrollTop += step;
    }, selector, Math.max(50, g.viewBottom - g.viewTop - 20));
    await browser.pause(250);
    g = await geo();
  }
  return out;
}

function sideBySide(a, b) {
  const gap = 16;
  const out = new PNG({ width: a.width + gap + b.width, height: Math.max(a.height, b.height) });
  out.data.fill(255);
  PNG.bitblt(a, out, 0, 0, a.width, a.height, 0, 0);
  PNG.bitblt(b, out, 0, 0, b.width, b.height, a.width + gap, 0);
  return PNG.sync.write(out);
}

describe('Blitz parity', function () {
  this.timeout(30 * 60_000);
  let OUT;
  let ua = '';
  const summary = [];

  let seeded = false;
  let prevSize = null;

  before(async function () {
    // Opt-in only: connected-ci globs connected-*.test.js, and an ungated
    // parity run would turn every mini battery red until the gate is green.
    // parity-job.sh sets MV_PARITY=1.
    if (process.env.MV_PARITY !== '1') this.skip();
    // Asked for explicitly: from here on, anything that would run nothing fails.
    await waitForApp();
    await waitForEmails();
    const hasSetter = await browser.execute(() => typeof window.__SETTINGS_STORE__?.getState?.().setEmailRenderer === 'function');
    const probe = await rpc('render.inspect', { docId: 2 ** 31 });
    if (!hasSetter || !(String(probe?.__error || '').includes('render_unknown_doc') || Array.isArray(probe?.elements))) {
      throw new Error(`MV_PARITY=1 but this build has no Blitz module (setter ${hasSetter}, probe ${JSON.stringify(probe)})`);
    }

    // Dynamic, after the skip: with the Blitz module deleted these files are
    // gone, and a static import would fail the whole e2e run at load.
    ({ assignParityIds } = await import('../../src/features/blitz/parity/parityIds.js'));
    ({ clusterLineCount, compareFixture } = await import('../../src/features/blitz/parity/compare.js'));
    ({ caseSummary, failedCase, reportTotals, unknownFixtureIds } = await import('../../src/features/blitz/parity/report.js'));
    const unknown = unknownFixtureIds(ONLY, MANIFEST);
    if (unknown.length || !EXPECTED_CASES) throw new Error(`MV_PARITY_ONLY names no fixture: ${unknown.join(', ') || '(none run)'}`);
    FRAME_SCRIPT = `return (${collectFrame.toString()})(${assignParityIds.toString()}, ${clusterLineCount.toString()});`;
    PROBE_SCRIPT = `return (${collectFrame.toString()})(${assignParityIds.toString()}, ${clusterLineCount.toString()}, ${JSON.stringify(PROBE)});`;

    OUT = process.env.MV_PARITY_OUT || join(browser.testDataDir, 'blitz-parity');
    mkdirSync(join(OUT, 'cases'), { recursive: true });

    await withYoda(async (client) => {
      try { await client.mailboxDelete(FOLDER); } catch { /* not there */ }
      await client.mailboxCreate(FOLDER);
      for (const [i, f] of FIXTURES.entries()) await client.append(FOLDER, corpusMessage(f, i), ['\\Seen']);
    });
    seeded = true;
    await reloadApp(); // folder lists are read at start-up
    await waitForEmails();
    prevSize = await browser.getWindowSize();
    const raised = await raiseWindow(1280, 900).catch((e) => String(e));
    if (raised !== 'ok') await browser.setWindowSize(1280, 900);
    await browser.execute(() => { window.__MV_PARITY__ = true; });
    await switchToFolder(YODA, FOLDER);

    if (SHOTS) {
      const locked = execFileSync('/bin/sh', ['-c',
        'ioreg -n Root -d1 -a | plutil -extract IOConsoleUsers.0.CGSSessionScreenIsLocked raw -o - - 2>/dev/null || echo false',
      ], { encoding: 'utf-8' }).trim();
      expect(locked).toBe('false'); // unlock the runner's screen, or run without MV_PARITY_SHOTS
    }
  });

  after(async function () {
    if (OUT) {
      writeFileSync(join(OUT, 'report.json'), `${JSON.stringify({
        date: new Date().toISOString(), ua, modes: MODES, widths: WIDTHS,
        cases: summary,
        // `complete` is the gate: every expected case ran (a case that threw is
        // in `cases` as failed, with its error) and passed.
        totals: reportTotals(summary, EXPECTED_CASES),
      }, null, 2)}\n`);
    }
    if (!seeded) return; // skipped: nothing was touched
    // Leave the app as the next spec expects it: web renderer, normal window,
    // not pinned on top, and no BlitzCorpus folder in yoda's sidebar.
    try { await setNarrow(false); await setRenderer('web'); await browser.execute(() => { delete window.__MV_PARITY__; }); } catch { /* app gone */ }
    try { await browser.execute(() => window.__TAURI__?.window?.getCurrentWindow?.()?.setAlwaysOnTop(false)); } catch { /* no window api */ }
    try { if (prevSize) await browser.setWindowSize(prevSize.width, prevSize.height); } catch { /* best effort */ }
    try { await withYoda(async (c) => { await c.mailboxDelete(FOLDER); }); } catch { /* already gone */ }
    try { await reloadApp(); await waitForEmails(); } catch { /* best effort */ }
  });

  // Plan D Task 13: every body surface's own document, in a probe iframe and through the real pre-pass into Blitz.
  // Runs before the reader matrix: the Blitz worker keeps the mail fonts the reader registers, which the probe
  // iframe would not have.
  describe('surfaces matrix', function () {
    this.timeout(30 * 60_000);
    if (MATRIX === 'reader') return;
    const labelOf = (c) => `${c.surface}${c.variant ? `-${c.variant}` : ''}-${c.width}`;

    before(async function () {
      if (process.env.MV_PARITY !== '1') this.skip(); // the outer before has already skipped without it
      await browser.waitUntil(() => browser.execute(() => typeof window.__MV_SURFACE_DOCS__?.docs === 'function'), {
        timeout: 20_000, interval: 250, timeoutMsg: 'MV_PARITY=1 but this build has no window.__MV_SURFACE_DOCS__ (surfaces/surfaceDocs.js)',
      });
    });
    after(async () => {
      try { await browser.execute(() => { document.getElementById('mv-parity-probe')?.remove(); delete window.__mvParityDocs; }); } catch { /* app gone */ }
    });

    // The probe frame: the surface's srcdoc at its natural width, in a box that scrolls (the screenshot walker needs a scroller).
    const mountProbe = (i) => browser.executeAsync((i, done) => {
      const d = window.__mvParityDocs[i];
      let box = document.getElementById('mv-parity-probe');
      if (!box) {
        box = document.createElement('div');
        box.id = 'mv-parity-probe';
        box.style.cssText = 'position:fixed;inset:0;overflow:auto;z-index:2147483647;background:#fff';
        document.body.appendChild(box);
      }
      box.innerHTML = '';
      const fr = document.createElement('iframe');
      fr.setAttribute('sandbox', 'allow-same-origin allow-scripts');
      fr.style.cssText = `width:${d.width}px;height:4000px;border:0;display:block`;
      const timer = setTimeout(() => done('timeout'), 15_000);
      fr.addEventListener('load', () => { clearTimeout(timer); done('ok'); }, { once: true });
      fr.srcdoc = d.iframeHtml;
      box.appendChild(fr);
    }, i);

    for (const mode of MODES) {
      for (const f of FIXTURES) {
        it(`${f.id} ${mode}: every surface within tolerance`, async function () {
          const raw = readFileSync(join(CORPUS, f.file), 'utf8');
          const dark = mode === 'dark';
          const cases = await browser.execute((raw, dark) => {
            window.__mvParityDocs = window.__MV_SURFACE_DOCS__.docs(raw, { dark, palette: 'graphite' });
            return window.__mvParityDocs.map((d, i) => ({ i, surface: d.surface, variant: d.variant || '', width: d.width }));
          }, raw, dark);
          expecting(`${f.id} ${mode}: the surfaces the hook builds`, () => expect(cases.map(labelOf)).toEqual(SURFACE_PLAN[mode]));
          const dpr = await browser.execute(() => window.devicePixelRatio);
          const scale = Math.min(4, Math.max(0.5, dpr));
          const failing = [];
          for (const c of cases) {
            const label = labelOf(c);
            const which = { fixture: f.id, mode, width: label };
            let recorded = false;
            let docId = null;
            try {
              // Iframe side.
              const mounted = await mountProbe(c.i);
              expecting(`${label}: the probe frame loaded`, () => expect(mounted).toBe('ok'));
              const runsDarkReader = dark && DR_SURFACES.has(c.surface);
              if (runsDarkReader) await forceDarkReaderPass(PROBE);
              const fonts = await settleProbe(PROBE);
              expecting(`${label}: a web font is still loading in the probe frame (${fonts})`, () => expect(fonts).not.toBe('timeout'));
              const frame = await browser.execute(PROBE_SCRIPT);
              expect(frame).not.toBeNull();
              expecting(`${label}: the frame must have elements to compare`, () => expect(frame.elements.length).toBeGreaterThan(0));
              ua = frame.ua;
              if (runsDarkReader) expecting(`${label}: Dark Reader still on its fallback sheet`, () => expect(frame.drFallbackActive).toBe(false));
              expecting('WKWebView UA carries "Safari"; regenerate the vectors with the safari profile (Task 10)', () => expect(/safari/i.test(frame.ua)).toBe(false));
              expecting(`${label}: probe frame width`, () => expect(frame.iframeWidth).toBe(c.width));

              // Blitz side: the real pre-pass, render.open at the same width and the app's scale, render.inspect.
              const opened = await browser.executeAsync((i, scale, done) => {
                (async () => {
                  const D = window.__MV_SURFACE_DOCS__;
                  const d = window.__mvParityDocs[i];
                  const html = await D.blitzHtml(d.blitz);
                  done(await window.__TAURI_INTERNALS__.invoke('daemon_rpc', { method: 'render.open', params: { html, cssWidth: d.width, scale, allowRemote: true, theme: D.workerTheme(d.blitz) } }));
                })().catch((e) => done({ __error: String((e && e.message) || e) }));
              }, c.i, scale);
              expecting(`${label}: render.open`, () => expect(opened.__error).toBeUndefined());
              docId = opened.docId;
              const settled = await rpc('render.image', { docId, settleOnly: true }); // remote images land, the layout settles
              expecting(`${label}: render.image settle`, () => expect(settled?.__error).toBeUndefined());
              const inspected = await rpc('render.inspect', { docId });
              expecting(`${label}: render.inspect`, () => expect(inspected?.__error).toBeUndefined());

              const result = compareFixture({ fixture: f.id, mode, width: label, iframe: frame.elements, blitz: inspected.elements, knownDiffs: KNOWN });
              console.log(`[blitzparity] ${f.id} ${mode} ${label} compared=${result.compared} failing=${result.failing.length} known=${result.known.length}`);
              expecting(`${label}: every iframe element was compared`, () => expect(result.compared).toBe(frame.elements.length));
              const line = { ...caseSummary(which, result), fonts };
              // A failing case keeps its elements for diagnosis; so does every export document (suspect checks:
              // table borders, the body margin, font families), which the comparator does not all measure.
              if (result.failing.length) line.top = result.failing.slice(0, 8);
              if (result.failing.length || c.surface.startsWith('export')) {
                mkdirSync(join(OUT, 'cases'), { recursive: true });
                writeFileSync(join(OUT, 'cases', `surf__${f.id.replace(/\//g, '__')}__${mode}__${label}.json`), `${JSON.stringify({ ...result, meta: { frameWidth: frame.width, iframeWidth: frame.iframeWidth, dpr: frame.dpr, fonts }, iframe: frame.elements, blitz: inspected.elements }, null, 2)}\n`);
              }
              summary.push(line);
              recorded = true;

              if (SHOTS) {
                // A viewport-high strip of each side (the probe box scrolls; a tall doc is cut at the strip).
                const stripCss = await browser.execute((max, sel) => {
                  const fr = document.querySelector(sel);
                  const doc = fr.contentDocument;
                  const full = Math.ceil(Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight));
                  // The iframe is 4000 high while measured; its content ends where the last element does.
                  let bottom = 0;
                  for (const el of doc.body.querySelectorAll('*')) { const r = el.getBoundingClientRect(); if (r.height > 0) bottom = Math.max(bottom, r.bottom); }
                  const h = Math.min(max, Math.max(40, Math.ceil(bottom || full)));
                  fr.style.height = `${h}px`;
                  return h;
                }, SHOT_MAX_CSS_HEIGHT, PROBE);
                await browser.pause(150);
                const TMP = join(OUT, '.tmp');
                mkdirSync(TMP, { recursive: true });
                const iframeShot = await captureElement(PROBE, join(TMP, 'shot-surf'));
                const img = await rpc('render.image', { docId });
                if (iframeShot && img?.png) {
                  const blitzShot = PNG.sync.read(Buffer.from(img.png, 'base64'));
                  const rows = Math.min(blitzShot.height, Math.round(stripCss * dpr));
                  const strip = new PNG({ width: blitzShot.width, height: rows });
                  PNG.bitblt(blitzShot, strip, 0, 0, blitzShot.width, rows, 0, 0);
                  const dir = join(OUT, 'shots', `${mode}-${label}`);
                  mkdirSync(dir, { recursive: true });
                  writeFileSync(join(dir, `${f.id.replace(/\//g, '__')}.png`), sideBySide(iframeShot, strip));
                }
              }
              if (!result.passed) failing.push({ width: label, failing: result.failing.slice(0, 12) });
            } catch (e) {
              if (!recorded) summary.push(failedCase(which, e));
              failing.push({ width: label, error: String((e && e.message) || e).split('\n')[0] });
            } finally {
              if (docId != null) { try { await rpc('render.close', { docId }); } catch { /* worker gone */ } }
            }
          }
          expecting(`${f.id} ${mode}: surfaces that differ from the iframe`, () => expect(failing).toEqual([]));
        });
      }
    }
  });

  // Plan B's matrix: the real reader, twice per case (iframe, then Blitz).
  describe('reader matrix', function () {
    this.timeout(30 * 60_000);
    if (MATRIX === 'surfaces') return;
    // A mail never downloads a font, so its fonts are installed before it is opened.
    before(async function () {
      if (process.env.MV_PARITY !== '1') this.skip(); // the outer before has already skipped without it
      for (const family of new Set(FIXTURES.flatMap((f) => mailFontsOf(readFileSync(join(CORPUS, f.file), 'utf8'))))) await installFont(family);
    });
    for (const mode of MODES) {
      for (const width of WIDTHS) {
        for (const f of FIXTURES) {
          it(`${f.id} ${mode} ${width}`, async function () {
            const which = { fixture: f.id, mode, width };
            let recorded = false;
            try {
              // Select the message before the iframe exists, so it never mounts on the previous case's.
              await openFixture(f.id);
              await assertOpened(f.id);
              await setRenderer('web');
              await setNarrow(width === 375);
              await assertOpened(f.id);
              await setEmailTheme(mode);
              if (mode === 'dark') await forceDarkReaderPass();
              const fonts = await settleFrame(mailFontsOf(readFileSync(join(CORPUS, f.file), 'utf8')));
              expecting(`${f.id}: the mail's web fonts did not load (${fonts}); the frame would be measured in a fallback font`, () => expect(fonts).not.toBe('timeout'));
              await assertOpened(f.id);
              const frame = await browser.execute(FRAME_SCRIPT);
              expect(frame).not.toBeNull();
              expecting(`${f.id}: the frame must have elements to compare`, () => expect(frame.elements.length).toBeGreaterThan(0));
              ua = frame.ua;
              expecting(`${f.id}: the corpus must not fold quotes (plan C owns folding)`, () => expect(frame.folds).toBe(0));
              expecting(`${f.id}: Dark Reader still on its fallback sheet`, () => expect(frame.drFallbackActive).toBe(false));
              expecting('WKWebView UA carries "Safari"; regenerate the vectors with the safari profile (Task 10)', () => expect(/safari/i.test(frame.ua)).toBe(false));

              const shotFile = join(OUT, 'shots', `${mode}-${width}`, `${f.id.replace(/\//g, '__')}.png`);
              // Temp captures live in the job's output dir, which the job's clone takes away.
              const TMP = join(OUT, '.tmp');
              mkdirSync(TMP, { recursive: true });
              const iframeShot = SHOTS ? await captureElement('iframe[sandbox]', join(TMP, 'shot-web')) : null;

              await setRenderer('blitz');
              await assertOpened(f.id);
              let root = null;
              await browser.waitUntil(async () => {
                root = await blitzRoot();
                return !!root && root.theme === mode && root.width === frame.width;
              }, { timeout: 20_000, interval: 250, timeoutMsg: `Blitz root never matched (theme ${mode}, width ${frame.width}): ${JSON.stringify(root)}` });
              // Let data: image updates settle: the rev must hold still for 750 ms.
              let rev = root.rev;
              await browser.waitUntil(async () => {
                await browser.pause(750);
                const now = (await blitzRoot())?.rev;
                const stable = now === rev;
                rev = now;
                return stable;
              }, { timeout: 15_000, interval: 10, timeoutMsg: 'Blitz rev never settled' });
              const reply = await rpc('render.inspect', { docId: root.docId });
              expecting(`render.inspect for ${f.id}`, () => expect(reply?.__error).toBeUndefined());

              const result = compareFixture({ fixture: f.id, mode, width, iframe: frame.elements, blitz: reply.elements, knownDiffs: KNOWN });
              const caseFile = join(OUT, 'cases', `${f.id.replace(/\//g, '__')}__${mode}__${width}.json`);
              writeFileSync(caseFile, `${JSON.stringify({ ...result, meta: { frameWidth: frame.width, iframeWidth: frame.iframeWidth, dpr: frame.dpr, blitzRoot: root, fonts }, iframe: frame.elements, blitz: reply.elements }, null, 2)}\n`);
              expecting(`${f.id}: every iframe element was compared`, () => expect(result.compared).toBe(frame.elements.length));
              summary.push({ ...caseSummary(which, result), fonts });
              recorded = true;

              if (SHOTS) {
                const blitzShot = await captureElement('[data-mv-parity-doc]', join(TMP, 'shot-blitz'));
                if (iframeShot && blitzShot) {
                  mkdirSync(join(OUT, 'shots', `${mode}-${width}`), { recursive: true });
                  writeFileSync(shotFile, sideBySide(iframeShot, blitzShot));
                }
              }
              expecting(`${f.id} ${mode} ${width}: ${result.failing.length} failing of ${result.compared}; first: ${JSON.stringify(result.failing.slice(0, 12))}`,
                () => expect(result.passed).toBe(true));
            } catch (e) {
              // A case that could not be measured is a failed case in the report, never a missing one.
              if (!recorded) summary.push(failedCase(which, e));
              throw e;
            }
          });
        }
      }
    }
  });
});
