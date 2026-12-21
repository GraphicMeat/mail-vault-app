// Run against a packaged MailVault preview on localhost. This script does
// not rebuild the demo, overwrite manual ratings, or touch the live profile.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = fileURLToPath(new URL('.', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'mailvault-audit-'));
const url = new URL(process.env.URL || 'http://127.0.0.1:5197/App/');
if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw Error('Use a loopback demo server.');
const dest = resolve(process.argv[2] || join(here, '../.cache/review'));
const env = { ...process.env, URL: url.href };
for (const name of ['DEVICES', 'ONLY', 'SECTIONS', 'OUTPUT', 'PLAYWRIGHT_MODULE']) delete env[name];
let failed = false;
function run(name, args = [], output) {
  const file = join(here, name + '.mjs');
  const result = spawnSync(process.execPath, [file, ...args], {
    env: output ? { ...env, OUTPUT: output } : env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) failed = true;
}
// The option walk has no report to merge, so it runs beside the audits.
const appearance = spawn(process.execPath, [join(here, 'appearance.mjs')], { env, stdio: 'inherit' });
const walked = new Promise((done) => appearance.on('close', done).on('error', done));
try {
  for (const name of ['preferences', 'accounts', 'system', 'features'])
    run(name, [], join(dir, 'df98-' + name + '.json'));
  run('report', [dest, dir]);
  if ((await walked) !== 0) failed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
else console.log('Report', join(dest, 'Checks.html'));
