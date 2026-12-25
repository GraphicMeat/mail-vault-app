// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const jobs = workflow.slice(workflow.indexOf('\njobs:'));

describe('Release workflow', () => {
  it('starts from a version tag, with nothing to type', () => {
    expect(workflow).toMatch(/^ {2}push:\n {4}tags: \['v\[0-9\]\*'\]$/m);
    expect(workflow).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(workflow).not.toContain('inputs.version');
    expect(workflow).not.toMatch(/^ {4}branches:/m);
  });

  it('refuses any ref but the tag of the version it holds', () => {
    const step = jobs.match(/- name: Check the tag\n(?: {8}.*\n)*? {8}run: \|\n((?: {10}.*\n)+)/)[1];
    const run = (ref) => spawnSync('bash', ['-c', step], { encoding: 'utf8', env: { ...process.env, GITHUB_REF: ref } }).status;
    expect(run(`refs/tags/v${version}`)).toBe(0);
    for (const ref of ['refs/heads/main', `refs/heads/release/v${version}`, 'refs/tags/v0.0.1']) expect(run(ref), ref).not.toBe(0);
  });

  it('checks the tag before any build', () => {
    const builds = [...jobs.matchAll(/^ {2}(build-[\w-]+):\n((?: {4}.*\n|\n)+)/gm)];
    expect(builds).toHaveLength(6);
    for (const [, name, body] of builds) expect(body, name).toMatch(/^ {4}needs: tag$/m);
  });

  it('leaves the release a draft on the existing tag', () => {
    expect(jobs).toMatch(/gh release create "\$VERSION" \\\n(?: +--.*\n)*? +--verify-tag \\/);
    expect(jobs).toMatch(/^ +--draft \\$/m);
  });
});
