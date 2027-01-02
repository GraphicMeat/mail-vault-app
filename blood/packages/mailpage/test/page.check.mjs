// The built pages in a real browser (Chromium; WebKit is checked on a Mac). Prints ok / BAD, exits 0 or 1.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const sample = (n) => read(`samples/${n}.html`);
(0, eval)(read('dist/mailpage.js'));
const { mailPage } = globalThis;

let bad = 0;
const check = (name, ok, detail = '') => { if (!ok) bad++; console.log(`${ok ? 'ok ' : 'BAD'} ${name}${detail === '' ? '' : `: ${detail}`}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch();
process.on('uncaughtException', (e) => { console.log(`BAD ${e.message}`); process.exit(1); });
const HOME = 'http://mail.test/';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** Opens `html` as the top document. `opaque` gives it no origin, as WKWebView's loadHTMLString without a base does. */
async function open(html, { width = 800, height = 600, host = true, opaque = true, settle = 150 } = {}) {
  const context = await browser.newContext({ viewport: { width, height } });
  context.setDefaultTimeout(5000);
  const page = await context.newPage();
  const leaks = [];
  const errors = [];
  let served = false;
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url === HOME && !served) {
      served = true;
      return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: opaque ? { 'Content-Security-Policy': 'sandbox allow-scripts allow-popups allow-forms allow-top-navigation' } : {}, body: html });
    }
    leaks.push(url);
    return route.fulfill({ contentType: 'image/png', body: PNG });
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  if (host) {
    await page.addInitScript(() => {
      if (window !== window.top) return;
      window.posted = [];
      window.webkit = { messageHandlers: { host: { postMessage: (m) => window.posted.push(JSON.parse(JSON.stringify(m))) } } };
    });
  }
  await page.goto(HOME, { waitUntil: 'load' }).catch(() => {});
  await wait(settle);
  const posted = (type) => page.evaluate((t) => window.posted.filter((m) => m.type === t), type);
  return { page, leaks, errors, posted, close: () => context.close() };
}
const build = (html, more) => mailPage.build({ html, ...more });
const last = async (o) => (await o.posted('height')).at(-1)?.height;
/** The document's height, taken with the window collapsed, so it is not measured against itself. */
async function realHeight(page) {
  const size = page.viewportSize();
  await page.setViewportSize({ width: size.width, height: 1 });
  const h = await page.evaluate(() => {
    const root = document.querySelector('html');
    return Math.max(root.scrollHeight, root.getBoundingClientRect().height);
  }).catch(() => page.evaluate(() => Document.prototype.querySelector.call(document, 'html').scrollHeight));
  await page.setViewportSize(size);
  return h;
}

// --- security
{
  // Without its refreshes, or it is gone before it can be asked.
  const raw = await open(sample('hostile').replace(/<meta[^>]*>/gi, ''), { opaque: false });
  const ran = await raw.page.evaluate(() => window.pwned);
  check('control: the hostile mail as it came runs and leaks', !!ran && raw.leaks.length > 3, `${ran}, ${raw.leaks.length} requests`);
  await raw.close();
}
for (const opaque of [true, false]) for (const theme of ['light', 'dark']) for (const external of [false, true]) {
  const label = `hostile, ${theme}, external ${external}, ${opaque ? 'no origin' : 'own origin'}`;
  const o = await open(build(sample('hostile'), { theme, external }), { opaque, settle: 300 });
  for (const id of ['js', 'handler', 'send']) await o.page.evaluate((i) => document.getElementById(i).click(), id);
  await wait(100);
  const state = await o.page.evaluate(() => ({ pwned: window.pwned ?? null, text: !!document.querySelector('#text'), base: document.baseURI, focus: document.activeElement.nodeName, forged: window.posted.some((m) => m.height === 1) }));
  check(`${label}: no script ran`, state.pwned === null && !state.forged, state.pwned ?? 'none');
  check(`${label}: no field took the keys`, state.focus === 'BODY', state.focus);
  // With external on, only its pictures may be asked for (the css.png background).
  const unwanted = o.leaks.filter((u) => !(external && /css\.png$/.test(u)));
  check(`${label}: no request, no navigation, no base`, unwanted.length === 0 && state.text && state.base === HOME, unwanted.join(' ') || 'none');
  await o.close();
}
{
  const raw = await open(sample('pictures'));
  check('control: the picture mail as it came asks for its files', raw.leaks.length >= 8, `${raw.leaks.length} requests`);
  await raw.close();
  for (const theme of ['light', 'dark']) {
    const shut = await open(build(sample('pictures'), { theme }), { settle: 300 });
    check(`pictures, ${theme}, external off: nothing asked for`, shut.leaks.length === 0, shut.leaks.join(' ') || 'none');
    check(`pictures, ${theme}: the inline picture shows`, await shut.page.evaluate(() => document.querySelector('#inline').naturalWidth === 1));
    await shut.close();
    const on = await open(build(sample('pictures'), { theme, external: true }), { settle: 300 });
    const wrong = on.leaks.filter((u) => !/^https:.*\.(?:png|gif)/.test(u));
    check(`pictures, ${theme}, external on: https pictures only`, on.leaks.some((u) => u.endsWith('photo.png')) && wrong.length === 0, `${on.leaks.length} pictures, others: ${wrong.join(' ') || 'none'}`);
    await on.close();
  }
}

// --- height
// `named` has elements called like document's own functions: Dark Reader stops on it, here and in MailVault today.
for (const name of ['newsletter', 'long-plain', 'reply-chain', 'wide-table', 'forced-dark', 'pictures', 'hostile', 'broken', 'named']) {
  for (const theme of ['light', 'dark']) for (const width of [800, 380]) {
    const o = await open(build(sample(name), { theme }), { width });
    const h = await last(o);
    const real = await realHeight(o.page);
    // The program gives the view that height; the page must be content with it.
    await o.page.setViewportSize({ width, height: Math.min(h || 1, 30000) });
    await wait(150);
    const after = await last(o);
    check(`height ${name}, ${theme}, ${width} wide`, Math.abs(h - real) <= 1 && after === h && (o.errors.length === 0 || (name === 'named' && theme === 'dark')), `posted ${h}, document ${real}, after resizing the view ${after}${o.errors.length ? `, ${o.errors}` : ''}`);
    await o.close();
  }
}
{
  const o = await open(build(sample('long-plain')), { width: 800 });
  const h = await last(o);
  await o.page.setViewportSize({ width: 500, height: 600 });
  await wait(200);
  const n = await last(o);
  const real = await realHeight(o.page);
  check('height follows a narrower view', n > h && Math.abs(n - real) <= 1, `${h} to ${n}, document ${real}`);
  await o.close();
}
{
  const o = await open(build(sample('pictures'), { external: true }));
  const before = await last(o);
  await o.page.evaluate(() => { const i = document.querySelector('#pic'); i.style.cssText = 'height:900px'; });
  await wait(150);
  check('height follows late content', await last(o) > before + 600, `${before} to ${await last(o)}`);
  await o.close();
}
{
  const o = await open(build(sample('wide-table')), { width: 600 });
  const s = await o.page.evaluate(() => { scrollTo(5000, 5000); return { x: scrollX, y: scrollY }; });
  check('a wide mail pans sideways, never down', s.x > 100 && s.y === 0, `x ${s.x}, y ${s.y}`);
  await o.close();
}

// --- folds
for (const theme of ['light', 'dark']) {
  const o = await open(build(sample('reply-chain'), { theme, labels: { hideQuote: 'Hide the old part' } }));
  const closed = await last(o);
  const quote = o.page.locator('[data-quote-toggle]');
  check(`folds, ${theme}: one quote, one signature, both closed`, await quote.count() === 1 && await o.page.locator('[data-sig-toggle]').count() === 1 && !(await o.page.locator('blockquote').first().isVisible()));
  await quote.click();
  await wait(150);
  const opened = await last(o);
  const real = await realHeight(o.page);
  check(`folds, ${theme}: opening posts the new height`, opened > closed && Math.abs(opened - real) <= 1, `${closed} to ${opened}, document ${real}`);
  check(`folds, ${theme}: label from the options`, (await quote.textContent()).includes('Hide the old part'));
  await quote.click();
  await wait(150);
  check(`folds, ${theme}: closing gives the first height back`, await last(o) === closed, await last(o));
  check(`folds, ${theme}: fold messages`, JSON.stringify(await o.posted('fold')) === '[{"type":"fold","open":true},{"type":"fold","open":false}]');
  await o.close();
}
{
  const count = async (signature) => {
    const o = await open(build(sample('reply-chain'), { signature }));
    const r = [await o.page.locator('[data-sig-toggle]').count(), await o.page.locator('.gmail_signature').first().isVisible()];
    await o.close();
    return r.join();
  };
  check('signature modes', await count('always-show') === '0,true' && await count('always-hide') === '0,false' && await count('collapsed') === '1,false');
}

// --- text
{
  const o = await open(build(sample('broken')));
  const links = await o.page.evaluate(() => [...document.links].map((a) => a.getAttribute('href')));
  check('bare addresses are links, a page hidden by its own CSS shows', links.join(' ') === 'mailto:office@example.com https://www.example.com/help' && await o.page.getByText('Last line that shows.').isVisible(), links.join(' '));
  await o.page.getByText('Last line that shows.').click({ clickCount: 3 });
  await wait(200);
  check('selection is posted', (await o.posted('selection')).at(-1)?.text.trim() === 'Last line that shows.', JSON.stringify((await o.posted('selection')).at(-1)));
  await o.close();
  const none = await open(build(sample('broken')), { host: false });
  check('no host: nothing thrown', none.errors.length === 0, none.errors.join(' ') || 'none');
  await none.close();
}

// --- dark
const reader = await browser.newPage();
const decode = (b64) => reader.evaluate(async (src) => {
  const img = new Image(); img.src = `data:image/png;base64,${src}`; await img.decode();
  const c = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
  const g = c.getContext('2d'); g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, img.width, img.height).data;
  let light = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 600) light++;
  return { corner: [d[0], d[1], d[2]].join(), light: light / (d.length / 4) };
}, b64);
{
  // The page in slow pieces, over a real server: every painted frame is looked at.
  const html = build(sample('forced-dark') + sample('long-plain'), { theme: 'dark', palette: 'teal' });
  const cut = html.indexOf('<body>') + 400;
  const pieces = [html.slice(0, 300), html.slice(300, cut), html.slice(cut, cut + 3000), html.slice(cut + 3000)];
  const server = createServer(async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    for (const p of pieces) { res.write(p); await wait(250); }
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // What shows before the page is the program's job; here it is a black page, so any light frame is ours.
  const page = await browser.newPage({ viewport: { width: 500, height: 400 } });
  await page.goto('data:text/html,<body style="background:black">');
  await page.screenshot();
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  cdp.on('Page.screencastFrame', (f) => { frames.push(f.data); cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); });
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'load' });
  await wait(300);
  await cdp.send('Page.stopScreencast');
  const seen = [];
  for (const f of frames) seen.push(await decode(f));
  const lightest = Math.max(...seen.map((s) => s.light));
  check('dark: no light frame while it loads', frames.length >= 3 && lightest < 0.2, `${frames.length} frames, at most ${(lightest * 100).toFixed(1)}% light pixels`);
  check('dark: the ground is the palette', seen.at(-1).corner === '10,21,23', seen.at(-1).corner);
  await page.close();
  server.closeAllConnections();
  server.close();
}
{
  const o = await open(build(sample('forced-dark'), { theme: 'dark', palette: { background: '#102030', text: '#f0e0d0' } }));
  const c = await o.page.evaluate(() => {
    const css = (s) => getComputedStyle(document.querySelector(s));
    return { ground: css('body').backgroundColor, card: css('td').backgroundColor, black: css('#black').color };
  });
  const sum = c.black.match(/\d+/g).slice(0, 3).reduce((a, b) => a + +b, 0);
  check('dark: own colours, one ground, forced black text is light', c.ground === 'rgb(16, 32, 48)' && c.card === c.ground && sum > 450, JSON.stringify(c));
  await o.close();
}

// --- thread
{
  const o = await open(read('dist/thread.html'), { opaque: true });
  const names = ['reply-chain', 'hostile', 'newsletter', 'forced-dark'];
  await o.page.evaluate((mails) => window.thread.set(mails), names.map((n) => ({ html: sample(n), theme: 'dark' })));
  await wait(800);
  const frames = await o.page.evaluate(() => [...document.querySelectorAll('iframe')].map((f) => ({ sandbox: f.getAttribute('sandbox'), h: f.getBoundingClientRect().height })));
  check('thread: one sandboxed frame per mail, none same-origin', frames.length === 4 && frames.every((f) => f.sandbox === 'allow-scripts allow-popups'));
  const inner = o.page.frames().filter((f) => f.parentFrame() === o.page.mainFrame());
  const real = [];
  for (const f of inner) real.push(await f.evaluate(() => { const r = document.documentElement; return Math.max(r.getBoundingClientRect().height, document.body.scrollHeight); }));
  check('thread: every frame is as tall as its mail', real.length === 4 && frames.every((f, i) => Math.abs(f.h - real[i]) <= 1), `${frames.map((f) => f.h)} for ${real}`);
  check('thread: nothing ran, nothing left', o.leaks.length === 0 && !(await o.page.evaluate(() => window.pwned)) && !(await inner[1].evaluate(() => window.pwned)), o.leaks.join(' ') || 'none');
  const total = await last(o);
  check('thread: posts its own height', Math.abs(total - await o.page.evaluate(() => document.body.scrollHeight)) <= 1, total);
  await inner[0].locator('[data-quote-toggle]').click();
  await wait(200);
  const grown = await o.page.evaluate(() => [...document.querySelectorAll('iframe')].map((f) => f.getBoundingClientRect().height));
  check('thread: a fold grows its own frame and the page', grown[0] > frames[0].h && grown.slice(1).every((h, i) => h === frames[i + 1].h) && await last(o) > total, `${frames[0].h} to ${grown[0]}, page ${total} to ${await last(o)}`);
  check('thread: messages say which mail', JSON.stringify(await o.posted('fold')) === '[{"type":"fold","open":true,"index":0}]', JSON.stringify(await o.posted('fold')));
  await o.page.evaluate((h) => window.thread.set([{ html: h }]), '<p>Only one now</p>');
  await wait(200);
  check('thread: set replaces', await o.page.locator('iframe').count() === 1 && await last(o) < total && o.errors.length === 0, `${await last(o)} ${o.errors}`);
  await o.close();
}

await browser.close();
console.log(bad ? `${bad} BAD` : 'all ok');
process.exit(bad ? 1 : 0);
