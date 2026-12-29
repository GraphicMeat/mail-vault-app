// GitHub drops a Mac job when no machine is free for 15 minutes. The nightly then starts itself again.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DROPPED = { name: 'build', conclusion: 'cancelled', runner_id: 0 };

/** Runs the script against a GitHub whose run has `jobs`; answers what it dispatched. */
function retry(jobs, attempt = '1', args = []) {
  const dir = mkdtempSync(join(tmpdir(), 'mv-retry-'));
  try {
    const sent = join(dir, 'sent');
    writeFileSync(sent, '');
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
case "$*" in
  *dispatches*) printf '%s\\n' "$*" >> '${sent}' ;;
  *) while [ "$1" != --jq ]; do shift; done; printf '%s' '${JSON.stringify({ jobs })}' | jq -r "$2" ;;
esac
`, { mode: 0o755 });
    const run = spawnSync('bash', ['scripts/nightly-retry.sh', 'nightly.yml', ...args], { encoding: 'utf8', env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '7', GITHUB_REF_NAME: 'main', ATTEMPT: attempt,
    } });
    expect(run.status, run.stderr).toBe(0);
    return readFileSync(sent, 'utf8').trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('a nightly GitHub had no Mac for', () => {
  it('starts again, counting the tries and keeping its inputs', () => {
    const sent = retry([{ name: 'check', conclusion: 'success', runner_id: 5 }, DROPPED], '2', ['force=true']);
    expect(sent).toContain('repos/o/r/actions/workflows/nightly.yml/dispatches');
    expect(sent).toContain('ref=main');
    expect(sent).toContain('inputs[attempt]=3');
    expect(sent).toContain('inputs[force]=true');
  });

  it('starts from the first try of a schedule, which has no inputs', () => {
    expect(retry([DROPPED], '')).toContain('inputs[attempt]=2');
  });

  it('gives up after 12 tries', () => {
    expect(retry([DROPPED], '12')).toBe('');
  });

  it('leaves a build that failed or ran out of time', () => {
    expect(retry([{ name: 'build', conclusion: 'failure', runner_id: 9 }])).toBe('');
    expect(retry([{ name: 'build', conclusion: 'cancelled', runner_id: 9 }])).toBe('');
  });

  it.each(['nightly.yml', 'nightly-testflight.yml'])('is wired into %s, and one cron starts the night', (file) => {
    const workflow = readFileSync(`.github/workflows/${file}`, 'utf8');
    const job = /\n  retry:\n([\s\S]*?)(?=\n  \w|$)/.exec(workflow)[1];
    expect(job).toContain('!cancelled()');
    expect(job).toContain('actions: write');
    expect(job).toContain(`scripts/nightly-retry.sh ${file}`);
    expect(workflow).toMatch(/^      attempt:$/m);
    expect(workflow.match(/- cron:/g)).toHaveLength(1);
  });
});
