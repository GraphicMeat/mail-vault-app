// The reader's own pages in a real browser (Chromium; WebKit is checked on a Mac): the page that makes the others, a mail's
// page with the cover of private mode, and the page of an export. `node page.check.mjs <folder with playwright>`.
// Prints ok / BAD, exits 0 or 1.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { chromium } = createRequire(`${process.argv[2] || process.cwd()}/x.js`)('playwright');
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
/** A constant of a Blood file as the program has it. */
const blood = (file) => JSON.parse(/= (".*")\n$/s.exec(read(`../${file}`))[1].replace(/\$\$/g, '$').replace(/\\u\{([0-9a-f]+)\}/g, (_, h) => `\\u${h.padStart(4, '0')}`));
let bad = 0;
const check = (name, ok, detail = '') => { if (!ok) bad++; console.log(`${ok ? 'ok ' : 'BAD'} ${name}${ok || detail === '' ? '' : `: ${detail}`}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const browser = await chromium.launch();

/** Opens a page without an address, as the program does, and notes whatever it asks the net for. */
async function open(html, width = 700) {
  const context = await browser.newContext({ viewport: { width, height: 500 } });
  const page = await context.newPage();
  const leaks = [];
  await context.route('**/*', (route) => { leaks.push(route.request().url()); return route.fulfill({ contentType: 'image/png', body: Buffer.from(PNG, 'base64') }); });
  await page.evaluate(() => { window.posted = []; window.webkit = { messageHandlers: { host: { postMessage: (m) => window.posted.push(JSON.parse(JSON.stringify(m))) } } }; });
  await page.setContent(html, { waitUntil: 'load' });
  await wait(200);
  return { page, leaks, posted: (type) => page.evaluate((t) => window.posted.filter((m) => m.type === t), type), close: () => context.close() };
}
const shell = (csp, script, body = '') => `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}"></head><body>${body}<script>${script}</script></body></html>`;

// ---- The maker ----
const maker = await open(shell("default-src 'none'; script-src 'unsafe-inline'", blood('page_text.blood')));
const labels = { showQuote: 'Show quoted text', hideQuote: 'Hide', showSignature: 'Show signature', hideSignature: 'Hide signature' };
let n = 0;
async function make(html, more = {}) {
  n += 1;
  await maker.page.evaluate((order) => window.make(order), { id: n, html, theme: 'light', palette: { background: '#ffffff', text: '#333333' }, external: false, signature: 'smart', privacy: false, names: [], terms: [], css: '', parts: {}, labels, ...more });
  return (await maker.posted('made')).find((m) => m.id === n).html;
}
const EVIL = `<p id="t">Hello Ona Oak</p><script>window.evil=1</script><img src=x onerror="window.evil=2"><img src="https://out.example/t.gif"><a href="javascript:window.evil=3">go</a>
<meta http-equiv="refresh" content="0;url=https://out.example/m"><style>@import url(https://out.example/a.css);p{background:url(https://out.example/b.png)}</style>
<iframe src="https://out.example/f"></iframe><form action="https://out.example/p"><button id="b">x</button></form><link rel="stylesheet" href="https://out.example/l.css"><svg onload="window.evil=4"></svg>`;
{
  const o = await open(await make(EVIL));
  await o.page.evaluate(() => document.querySelector('a')?.click()).catch(() => {});
  check('no script of a mail runs', (await o.page.evaluate(() => window.evil)) === undefined, await o.page.evaluate(() => window.evil));
  check('nothing is loaded from outside', o.leaks.length === 0, o.leaks.join(' '));
  check('the page says how tall it is', (await o.posted('height')).length > 0);
  check('the maker never ran or loaded any of it', maker.leaks.length === 0 && (await maker.page.evaluate(() => window.evil)) === undefined);
  await o.close();
}
{
  const o = await open(await make('<p>See cid:word here</p><img id="a" src="cid:there@x"><img id="b" src=\'cid:gone%40x\' alt="Plan" width="200" height="90"><img id="c" src="cid:gone@x">', { parts: { 'there@x': `data:image/png;base64,${PNG}` } }));
  const seen = await o.page.evaluate(() => [...document.images].map((i) => `${i.complete && i.naturalWidth > 0} ${i.src.slice(0, 15)} ${i.width}x${i.height}`).join(' | ') + document.querySelector('p').innerText);
  check('a picture of the mail that is missing is a quiet place as large as it', seen === 'true data:image/png; 1x1 | true data:image/svg+ 200x90 | true data:image/svg+ 48x48See cid:word here' && o.leaks.length === 0, seen);
  await o.close();
}
{
  // What pages.blood makes of a mail without HTML, with its own style.
  const css = /WORDS_CSS: str = "(.*)"/.exec(read('../pages.blood'))[1];
  const o = await open(await make('<div class="mv-words">One &lt;b&gt;\nSee https://x.example/a and ona@x.example\n<div class="gmail_signature">-- \nOna</div></div>', { css }));
  const seen = await o.page.evaluate(() => ({ text: document.querySelector('.mv-words').innerText, links: [...document.querySelectorAll('.mv-words a')].map((a) => a.getAttribute('href')), pad: getComputedStyle(document.body).padding, size: getComputedStyle(document.querySelector('.mv-words')).fontSize }));
  check('plain text keeps its lines and tags as text', seen.text.startsWith('One <b>\nSee https://x.example/a'), seen.text);
  check('its addresses are links', seen.links.join() === 'https://x.example/a,mailto:ona@x.example', seen.links.join());
  check('it has the measures of Blood’s drawing', seen.pad === '14px 16px' && seen.size === '15px', `${seen.pad} ${seen.size}`);
  await o.close();
}
{
  const o = await open(await make('<img src="https://out.example/a.png"><script>window.evil=1</script>', { external: true }));
  check('once allowed, pictures load and scripts still don’t', o.leaks.join() === 'https://out.example/a.png' && (await o.page.evaluate(() => window.evil)) === undefined, o.leaks.join());
  await o.close();
}
{
  const o = await open(await make('<img src="cid:one"><p>x</p>', { parts: { one: `data:image/png;base64,${PNG}` } }));
  check('a picture of the mail itself stands in it', await o.page.evaluate(() => document.querySelector('img').naturalWidth === 1) && o.leaks.length === 0);
  await o.page.evaluate(() => document.querySelector('img').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  check('a right click says what it was on', (await o.posted('menu'))[0]?.image.startsWith('data:image/png;base64,'));
  await o.close();
}
{
  const html = await make('<p>Lunch with Ona Oak, ona@x.example</p><script></script>', { privacy: true, names: ['Ona Oak'] });
  const o = await open(html);
  const seen = () => o.page.evaluate(() => ({ text: [...document.querySelectorAll('.mv-pii')].map((e) => e.textContent), all: document.body.innerText, op: document.documentElement.style.opacity }));
  const masked = await seen();
  check('private mode: names and addresses are covered, and the page says so', masked.op === '' && !masked.all.includes('Oak') && !masked.all.includes('ona@') && (await o.posted('masked')).at(-1)?.on === true, JSON.stringify(masked));
  check('private mode: the cover is there before the first line of the mail', html.indexOf('"privacy":true') < html.indexOf('Lunch') && html.indexOf('"privacy":true') > 0);
  await o.page.evaluate(() => readerPage.privacy(false, []));
  check('without it the mail is as it was', (await seen()).all.includes('Ona Oak, ona@x.example') && (await o.posted('masked')).at(-1)?.on === false);
  await o.close();
}
{
  const o = await open(await make('<p>One cup of tea. <b>Tea</b> time</p>', { terms: ['tea'] }));
  const marks = () => o.page.evaluate(() => document.querySelectorAll('mark.mv-search-hit').length);
  check('the words searched for are marked', await marks() === 2, await marks());
  await o.page.evaluate(() => readerPage.mark(['cup']));
  check('and others after them', await marks() === 1);
  await o.close();
}
{
  const o = await open(await make('<p>Hi</p>', { css: 'html{background:#0a84ff!important}' }));
  check('a bubble’s page has the bubble’s ground', (await o.page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)) === 'rgb(10, 132, 255)');
  await o.close();
}

{
  // What pages.blood makes of plain text in a bubble (`said_html`, `words_css`).
  const css = 'html,body{padding:0!important}.mv-fit{width:fit-content;max-width:100%;padding:10px 16px 10px;white-space:pre-wrap;overflow-wrap:break-word;font-size:14px;line-height:20px}';
  const o = await open(await make('<div class="mv-fit">Ok, thanks<div class="gmail_signature">-- \nOna</div><div class="gmail_quote">On Monday Bo wrote:\n&gt; A much longer line than what was said by Ona here</div></div>', { css, terms: ['thanks'] }));
  const wide = async () => (await o.posted('width')).at(-1)?.width;
  const high = async () => (await o.posted('height')).at(-1)?.height;
  const [w0, h0] = [await wide(), await high()];
  check('a bubble is as wide as its words, and its signature and quote are folded', w0 > 60 && w0 < 200 && !(await o.page.evaluate(() => document.body.innerText)).includes('longer'), `${w0} ${h0}`);
  await o.page.evaluate(() => document.querySelector('[data-quote-toggle]').click());
  await wait(50);
  check('unfolded it is wider and higher', await wide() > w0 + 50 && await high() > h0, `${await wide()} ${await high()}`);
  check('a search is marked in it', await o.page.evaluate(() => document.querySelector('mark.mv-search-hit')?.textContent === 'thanks'));
  await o.page.evaluate(() => { getSelection().removeAllRanges(); document.querySelector('.mv-fit').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  check('a double click that picks no word opens the mail', (await o.posted('open')).length === 1);
  await o.close();
}
{
  const o = await open(await make(`<pre class="mv-source">${'Received: by https://x.example/a &lt;img src=cid&#58;a&gt;\n'.repeat(20000)}</pre>`, { css: 'body{padding:16px!important}.mv-source{margin:0;padding:0;max-height:400px;overflow:auto;white-space:pre-wrap;word-break:break-all}', signature: 'always-show' }));
  const seen = await o.page.evaluate(() => { const e = document.querySelector('.mv-source'); return { n: e.textContent.length, first: e.textContent.split('\n')[0], links: document.links.length, moves: e.scrollHeight > e.clientHeight }; });
  check('a source of a megabyte is there letter by letter, without links, and moves by itself', seen.n === 980000 && seen.first === 'Received: by https://x.example/a <img src=cid:a>' && seen.links === 0 && seen.moves && (await o.posted('height')).at(-1).height < 500, JSON.stringify(seen));
  await o.close();
}
{
  const o = await open(await make(`<p>${'line<br>'.repeat(200)}</p>`));
  await o.page.setViewportSize({ width: 700, height: 4000 });
  await o.page.mouse.move(40, 30);
  await o.page.mouse.down();
  await o.page.mouse.move(60, 300, { steps: 4 });
  await wait(150);
  const last = (await o.posted('pull')).at(-1);
  const long = () => o.page.evaluate(() => String(getSelection()).length);
  const before = await long();
  await o.page.evaluate(() => readerPage.pulled(200));
  check('a selection goes on under a pointer that rests', last?.y === 300 && await long() > before + 20, `${JSON.stringify(last)} ${before} ${await long()}`);
  await o.page.mouse.up();
  const n = (await o.posted('pull')).length;
  await wait(150);
  check('and ends with the button', (await o.posted('pull')).length === n);
  await o.close();
}

// ---- The export ----
const words = { locale: 'en', 'common.from': 'From', 'common.to': 'To', 'common.messageCount': '{{count}} messages', 'common.messageCount.1': '{{count}} message', 'export.imageNotMirrored': 'Image not mirrored ({{host}})',
  'svc.exportDocument.exportedFromMailvault': 'Exported from MailVault', 'svc.exportDocument.remoteAssetsMirrored': '{{stats}} of {{attempted}} remote assets mirrored', 'svc.exportDocument.trackingPixelsRemoved': '{{removed}} tracking pixels removed', 'svc.exportNaming.untitled': 'Untitled' };
const message = (more = {}) => ({ uid: 1, subject: 'Plan', from: { name: 'Ona Oak', address: 'ona@x.example' }, to: [{ name: '', address: 'me@y.example' }], cc: [], replyTo: [], date: '2026-06-03T10:00:00Z', stamp: '3 Jun 2026, 10:00', messageId: '1@x', html: '<p>Lunch with Ona Oak</p><img width="40" height="40" src="https://out.example/a.png"><script>window.evil=1</script>', text: '', removed: 2, parts: {}, accountEmail: 'me@y.example', files: [{ name: 'a.pdf', kind: 'application/pdf', base64: 'YWJj' }], ...more });
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";
const x = await open(shell(CSP, blood('export_text.blood'), '<div id="box"></div>'), 900);
let id = 0;
async function run(more = {}) {
  id += 1;
  await x.page.evaluate((order) => { window.exporter.run(order); }, { id, show: false, format: 'image', layout: 'single', mirror: false, redact: null, width: 820, account: 'me@y.example', mailbox: 'INBOX', words, messages: [message()], ...more });
  for (let k = 0; k < 100; k++) {
    for (const f of await x.posted('fetch')) await x.page.evaluate(([at, png]) => window.exporter.fetched(at, { mime: 'image/png', base64: png, bytes: 70, width: 40, height: 40 }), [f.n, PNG]);
    const done = (await x.page.evaluate(() => window.posted)).filter((m) => m.id === id && m.type !== 'fetch');
    if (done.length) return done[0];
    await wait(100);
  }
  return {};
}
const size = (b64) => { const b = Buffer.from(b64 || '', 'base64'); return b.length > 24 ? [b.readUInt32BE(16), b.readUInt32BE(20)] : []; };
{
  const made = await run();
  const [w, h] = size(made.files?.[0]?.base64);
  check('a mail becomes one picture, twice as fine as it is wide', made.files?.length === 1 && w === 1640 && h > 200, `${JSON.stringify(made).slice(0, 200)} ${w}x${h}`);
  check('it is named after the mail, its files go beside it', /Plan.*\.png$/.test(made.files?.[0]?.name || '') && made.sidecars?.[0]?.name === 'a.pdf' && made.sidecars[0].base64 === 'YWJj', JSON.stringify([made.files?.[0]?.name, made.sidecars]));
  check('pictures from outside are not asked for when they aren’t wanted', (await x.posted('fetch')).length === 0);
}
{
  const made = await run({ format: 'html', mirror: true });
  const html = Buffer.from(made.files?.[0]?.base64 || '', 'base64').toString('utf8');
  check('a picture from outside is asked of the program once', (await x.posted('fetch')).map((f) => `${f.url} ${f.account}`).join() === 'https://out.example/a.png me@y.example', JSON.stringify(await x.posted('fetch')));
  check('the HTML file has the mail, its file and no address to load', html.includes('Lunch with Ona Oak') && html.includes('YWJj') && !html.includes('src="https://out.example') && !/window\.evil/.test(html), html.length);
  const o = await open(html, 900);
  check('opened alone it loads nothing and runs nothing of the mail', o.leaks.length === 0 && (await o.page.evaluate(() => window.evil)) === undefined, o.leaks.join());
  await o.close();
}
{
  const made = await run({ format: 'html', redact: { style: 'bar', names: ['Ona Oak'] } });
  const html = Buffer.from(made.files?.[0]?.base64 || '', 'base64').toString('utf8');
  check('a redacted file says no name, not in its text, its name or its files', html.length > 500 && !/Ona|Oak|me@y/.test(html) && !/Ona/.test(made.files[0].name) && !html.includes('a.pdf'), (html.match(/.{30}(Ona|Oak|me@y|a\.pdf).{30}/) || [made.files?.[0]?.name])[0]);
}
{
  const two = [message(), message({ uid: 2, subject: 'Re: Plan', date: '2026-06-04T10:00:00Z', files: [] })];
  check('a conversation as one picture, or one for each mail', (await run({ messages: two })).files?.length === 1 && (await run({ messages: two, layout: 'separate' })).files?.length === 2);
  const shown = await run({ show: true, messages: two });
  check('the preview shows it', shown.type === 'shown' && await x.page.evaluate(() => document.querySelectorAll('#box img').length === 1));
  const frame = await run({ show: true, format: 'html' });
  check('the preview of a file is a frame without scripts', frame.type === 'shown' && await x.page.evaluate(() => document.querySelector('#box iframe')?.getAttribute('sandbox') === ''));
}
{
  const social = { dark: true, hideTo: true, size: 'landscape', background: { type: 'gradient', id: 'ocean' }, padding: 64, radius: 12, shadow: true, chrome: true, brand: true };
  const made = await run({ social });
  const [w, h] = size(made.files?.[0]?.base64);
  check('a picture to post has the size that was picked, and no files beside it', w === 3200 && h === 1800 && made.files?.[0]?.name.endsWith(' - social.png') && made.sidecars?.length === 0, JSON.stringify([w, h, made.files?.[0]?.name, made.why]));
  const at = (b64, points) => x.page.evaluate(async ([data, all]) => { const i = new Image(); i.src = `data:image/png;base64,${data}`; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const g = c.getContext('2d'); g.drawImage(i, 0, 0); return all.map(([px, py]) => [...g.getImageData(px, py, 1, 1).data]); }, [b64, points]);
  const [corner, bar] = await at(made.files?.[0]?.base64, [[2, 2], [1600, 140]]);
  check('on the ground that was picked, in a dark frame', corner[2] > 100 && corner[0] < 40 && bar[0] < 60, JSON.stringify([corner, bar]));
  const clear = await run({ social: { ...social, size: 'auto', background: { type: 'transparent' }, brand: false } });
  check('without a ground it is clear around the card', (await at(clear.files?.[0]?.base64, [[2, 2]]))[0][3] === 0);
  const a = await run({ social, redact: { style: 'blur', names: [] } });
  const b = await run({ social, redact: { style: 'blur', names: ['Ona Oak'] } });
  check('a name that is known is masked in it, and in its name', a.files?.[0]?.base64 !== b.files?.[0]?.base64 && !/Ona/.test(b.files?.[0]?.name));
  const shown = await run({ social: { ...social, size: 'story' }, show: true });
  check('its preview is smaller than the file', shown.type === 'shown' && await x.page.evaluate(() => { const i = document.querySelector('#box img'); return i.className === 'card' && i.naturalHeight <= 1400; }));
  if (process.env.SHOT) (await import('node:fs')).writeFileSync(process.env.SHOT, Buffer.from(made.files[0].base64, 'base64'));
}
check('the page of the export loaded nothing by itself', x.leaks.length === 0, x.leaks.join());
await browser.close();
console.log(bad ? `BAD ${bad}` : 'all ok');
process.exit(bad ? 1 : 0);
