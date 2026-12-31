// Render the link preview card in the website's blue design, with its own fonts and pictures.
import { chromium } from 'playwright';
import { readFileSync, copyFileSync } from 'node:fs';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '..');
const data = (path, type) => `data:${type};base64,${readFileSync(resolve(root, 'website', path)).toString('base64')}`;
const html = `<!doctype html><style>
@font-face{font-family:Source;src:url(${data('b/mv-roman.ttf', 'font/ttf')})}
@font-face{font-family:Source;src:url(${data('b/mv-italic.ttf', 'font/ttf')});font-style:italic}
@font-face{font-family:Inter;src:url(${data('assets/fonts/inter-var-latin.woff2', 'font/woff2')});font-weight:100 900}
*{box-sizing:border-box;margin:0}
body{position:relative;width:1200px;height:630px;overflow:hidden;background:#fff;color:#112b50;font-family:Inter;text-align:center}
.coast{position:absolute;inset:0;background:url(${data('b/coast.webp', 'image/webp')}) center bottom/1300px auto no-repeat;mask-image:linear-gradient(transparent 12%,#000 32%)}
.brand,h1,p{position:relative}
.brand{display:flex;justify-content:center;align-items:center;gap:12px;padding-top:30px;font-size:34px;font-weight:700;letter-spacing:-.03em}
.brand img{width:50px}
.brand span span,em{color:#0956a9}
h1{margin-top:14px;font:400 84px/1.02 Source;letter-spacing:-.04em}
p{margin-top:18px;font-size:27px;font-weight:600;letter-spacing:-.015em}
.app{position:absolute;left:220px;top:366px;width:760px;border-radius:14px;box-shadow:0 22px 56px -15px #12386f73,0 3px 14px #112b5033}
</style><div class="coast"></div>
<div class="brand"><img src="${data('b/mailvault-icon-blue.png', 'image/png')}"><span><span>Mail</span>Vault</span></div>
<h1>Fast search. Private mail.<br><em>Yours to keep.</em></h1>
<p>Free for macOS, Windows &amp; Linux</p>
<img class="app" src="${data('b/inbox.webp', 'image/webp')}">`;
const card = resolve(root, 'website/assets/og-mailvault-blue.png');
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.setContent(html);
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: card });
await browser.close();
// Keep historical URLs current for existing links and crawlers that retain them.
for (const legacyPath of ['website/assets/og-mailvault-en-v3.png', 'website/og-image.png', 'og-image.png']) {
  copyFileSync(card, resolve(root, legacyPath));
}
console.log('Generated website/assets/og-mailvault-blue.png (1200 × 630)');
