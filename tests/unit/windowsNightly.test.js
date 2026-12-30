import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const workflow = readFileSync('.github/workflows/nightly-windows.yml', 'utf8');

describe('the Windows nightly', () => {
  it('runs only by hand', () => {
    expect(workflow.match(/^on:\n((?: {2}.*\n)+)/m)[1].trim()).toBe('workflow_dispatch:');
  });

  it('uses the signed Windows build, with a version the updater can order', () => {
    expect(workflow).toContain('uses: ./.github/workflows/build-windows.yml');
    expect(workflow).toMatch(/id-token: write/);
    expect(workflow).toContain('-nightly.$(date -u +%Y%m%d%H%M).g');
  });

  // nightly.yml deletes its own release every night, and a full release would
  // become "latest", which every stable install reads its update from.
  it('publishes a prerelease on a tag of its own', () => {
    expect(workflow).toContain('gh release create nightly-windows');
    expect(workflow).toContain('--prerelease');
    expect(workflow).not.toMatch(/gh release (delete|create|upload) nightly /);
  });
});
