// Runs each script even when one before it failed, then names those that did:
//   node scripts/run-all.mjs a.mjs b.mjs
import { spawnSync } from 'node:child_process';

const failed = process.argv.slice(2).filter((file) => spawnSync(process.execPath, [file], { stdio: 'inherit' }).status !== 0);
if (failed.length) {
  console.error('Failed: ' + failed.join(', '));
  process.exitCode = 1;
}
