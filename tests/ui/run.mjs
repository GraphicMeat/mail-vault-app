import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { build, preview } from 'vite';
import { inspect } from './check.mjs';
import { runJourneys } from './journeys.mjs';

const cases = await inspect();
const parent = resolve('prototypes/desktop/.cache/reports');
mkdirSync(parent, { recursive: true });
const report = mkdtempSync(join(parent, 'run-'));
const outDir = join(report, 'App');
console.log('UI report directory', report);
await build({ configFile: 'prototypes/desktop/vite.config.mjs', logLevel: 'error', build: { outDir } });
writeFileSync(
  join(report, 'index.html'),
  '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=Checks.html"><a href="Checks.html">Interaction checks</a>',
);
const server = await preview({
  configFile: false,
  build: { outDir: report },
  preview: { host: '127.0.0.1', port: 0 },
});
try {
  const url = new URL('App/', server.resolvedUrls.local[0]);
  await runJourneys(url, cases, report);
  if (!process.argv.includes('--journeys-only')) {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['prototypes/desktop/qa/run.mjs', report], {
        stdio: 'inherit',
        env: { ...process.env, URL: url.href },
      });
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    });
    if (result !== 0) throw Error('UI checks failed. See ' + report);
  }
} finally {
  await server.close();
}
