// Builds today's page when it is missing or old, serves it on this machine only, and opens it in Chromium.
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const APP = process.env.MAILVAULT_APP || '/home/user/mail-vault-app';
const OUT = process.env.TODAY_OUT || '/tmp/checker/today';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
/** A fixed moment, so "today" and "yesterday" in the made-up mail never change. */
export const NOW = new Date('2027-01-04T10:00:00Z');

export function build(force = false) {
  const page = resolve(here, '../today');
  const age = file => (statSync(file).isDirectory() ? Math.max(...readdirSync(file).map(f => age(join(file, f)))) : statSync(file).mtimeMs);
  const built = join(OUT, 'gallery.html');
  if (!force && existsSync(built) && statSync(built).mtimeMs > Math.max(age(page), age(join(APP, 'src')))) return;
  const done = spawnSync(process.execPath, [join(APP, 'node_modules/vite/bin/vite.js'), 'build', '--config', join(page, 'vite.config.mjs')],
    { cwd: APP, env: { ...process.env, TODAY_OUT: OUT }, encoding: 'utf8' });
  if (done.status) throw new Error(`building today's page failed:\n${done.stderr || done.stdout}`);
}

export async function open({ width = 900, height = 800, colorScheme = 'light' } = {}) {
  const server = createServer((req, res) => {
    const file = join(OUT, normalize(decodeURIComponent(req.url.split('?')[0])));
    if (!file.startsWith(OUT) || !existsSync(file) || statSync(file).isDirectory()) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' }).end(readFileSync(file));
  });
  const port = Number(process.env.TODAY_PORT || 5186);
  await new Promise((ok, no) => server.once('error', no).listen(port, '127.0.0.1', ok));
  const require = createRequire(join(process.env.NODE_PATH || '/opt/node-tools/node_modules', 'x.js'));
  const browser = await require('playwright').chromium.launch();
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme, locale: 'en-GB', timezoneId: 'UTC' });
  const page = await context.newPage();
  page.on('pageerror', e => console.error(`today's page: ${e.message}`));
  const cdp = await context.newCDPSession(page);
  return { page, cdp, url: `http://127.0.0.1:${port}`, close: async () => { await browser.close(); server.close(); } };
}

export const STILL = '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}';
