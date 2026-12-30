#!/usr/bin/env node
/**
 * Runs every test named in docs/records-archive-tests.md and writes the table with
 * its results to <file>, for the release (release.yml):
 *   node scripts/records-evidence.mjs <file>
 * Exits nonzero when a named test failed or did not run.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TABLE = 'docs/records-archive-tests.md';

/** Every [promise, file, test] of the table. */
export const demands = (md) => md.split('\n')
  .filter((line) => line.startsWith('| ') && !/^\| (Promise|---) /.test(line))
  .flatMap((line) => {
    const [promise, file, tests] = line.slice(2, -2).split(' | ');
    return tests.split(', ').map((test) => ({ promise, file, test }));
  });

/** The tests cargo ran and that passed or failed, by their plain name. */
export const cargoResults = (out) => new Map([...out.matchAll(/^test (?:\S+::)?(\w+) \.\.\. (ok|FAILED|ignored)/gm)]
  .map(([, name, result]) => [name, result === 'ok' ? 'passed' : result.toLowerCase()]));

export const report = ({ rows, results, version, commit, date, log }) => {
  const word = (r) => results.get(r.test) ?? 'did not run';
  return [
    `# MailVault ${version}: records archive test results`, '',
    `Commit ${commit}, run ${date} on ${process.platform} ${process.arch}. The promises are explained in \`${TABLE}\`.`, '',
    `${rows.filter((r) => word(r) === 'passed').length} of ${rows.length} passed.`, '',
    '| Promise | Test | Result |', '| --- | --- | --- |',
    ...rows.map((r) => `| ${r.promise} | ${r.test} | ${word(r)} |`), '',
    '## Output', '', '```', log.trim(), '```', '',
  ].join('\n');
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  if (!target) { console.error('usage: records-evidence.mjs <file>'); process.exit(2); }
  const rows = demands(readFileSync(TABLE, 'utf8'));
  const run = (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] });
    process.stdout.write(r.stdout ?? '');
    return `$ ${cmd} ${args.join(' ')}\n${r.stdout ?? r.error}`;
  };
  const rust = [
    ['-p', 'mailvault-core', '--lib', 'records::'],
    ['-p', 'mailvault-core', '--test', 'records_proof'],
    ['-p', 'mailvault-daemon', 'records'],
  ].map((args) => run('cargo', ['test', '--no-fail-fast', ...args])).join('\n');
  const json = path.join(mkdtempSync(path.join(tmpdir(), 'mv-evidence-')), 'vitest.json');
  const js = run('npx', ['vitest', 'run', '--reporter=default', '--reporter=json', `--outputFile.json=${json}`,
    ...new Set(rows.map((r) => r.file).filter((f) => f.endsWith('.js')))]);
  const results = cargoResults(rust);
  for (const file of JSON.parse(readFileSync(json, 'utf8')).testResults) {
    for (const t of file.assertionResults) results.set(t.title, t.status);
  }
  writeFileSync(target, report({
    rows, results, log: `${rust}\n${js}`,
    version: JSON.parse(readFileSync('package.json', 'utf8')).version,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    date: new Date().toISOString(),
  }));
  const bad = rows.filter((r) => results.get(r.test) !== 'passed');
  for (const r of bad) console.error(`${r.test}: ${results.get(r.test) ?? 'did not run'}`);
  process.exit(bad.length ? 1 : 0);
}
