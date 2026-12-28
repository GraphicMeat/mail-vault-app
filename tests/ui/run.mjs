import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { build, preview } from 'vite';
import { inspect } from './check.mjs';
import { runJourneys } from './journeys.mjs';

// node tests/ui/run.mjs                      everything: the journeys, then every catalog audit
//   --journeys-only [--only=a.json,b.json]    the journeys, or the named ones
//   --audit=<name>                            one audit of prototypes/desktop/qa, alone
//   --report=<dir>                            the report from the audits' df98-*.json in <dir>
const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const audit = option('audit');
const audits = option('report');
const only = option('only')?.split(',');
const cases = audit || audits ? [] : (await inspect()).filter((c) => !only || only.includes(c.filename));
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
const run = async (script, args, env) => {
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['prototypes/desktop/qa/' + script + '.mjs', ...args], {
      stdio: 'inherit',
      env: { ...process.env, ...env },
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
  if (code !== 0) throw Error('UI checks failed. See ' + report);
};
if (audits) {
  await run('report', [report, resolve(audits)]);
  process.exit();
}
const server = await preview({
  configFile: false,
  build: { outDir: report },
  preview: { host: '127.0.0.1', port: 0 },
});
try {
  const url = new URL('App/', server.resolvedUrls.local[0]);
  if (audit) await run(audit, [], { URL: url.href, OUTPUT: join(report, 'df98-' + audit + '.json') });
  else {
    await runJourneys(url, cases, report);
    if (!process.argv.includes('--journeys-only')) await run('run', [report], { URL: url.href });
  }
} finally {
  await server.close();
}
