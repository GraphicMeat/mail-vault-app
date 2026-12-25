import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { buildOutcome, groupsToAdd, nextPatch, status, token } from '../../scripts/testflight.mjs';

const workflow = readFileSync('.github/workflows/nightly-testflight.yml', 'utf8');

describe('TestFlight helper', () => {
  it('names the version after this one, since a version on sale takes no more builds', () => {
    expect(nextPatch('2.28.1')).toBe('2.28.2');
    expect(() => nextPatch('2.28')).toThrow();
  });

  it('waits while Apple processes, ends on valid, and fails on a refusal', () => {
    expect(buildOutcome([])).toBe('wait');
    expect(buildOutcome([{ attributes: { processingState: 'PROCESSING' } }])).toBe('wait');
    expect(buildOutcome([{ attributes: { processingState: 'VALID' } }])).toBe('ready');
    expect(buildOutcome([{ attributes: { processingState: 'INVALID' } }])).toBe('refused');
    expect(buildOutcome([{ attributes: { processingState: 'FAILED' } }])).toBe('refused');
  });

  it('adds the build by hand only to internal groups Apple does not feed itself', () => {
    const group = (id, isInternalGroup, hasAccessToAllBuilds) => ({ id, attributes: { isInternalGroup, hasAccessToAllBuilds } });
    const groups = [group('auto', true, true), group('manual', true, false), group('public', false, false)];
    expect(groupsToAdd(groups).map((g) => g.id)).toEqual(['manual']);
  });

  it('reports testers by state only: the log is public', async () => {
    const app = { id: 'A', attributes: { name: 'MailVault App', bundleId: 'com.mailvault.app' } };
    const answers = {
      apps: [app],
      betaGroups: [{ id: 'G', attributes: { name: 'Secret name', isInternalGroup: true, hasAccessToAllBuilds: true } }],
      'betaGroups/G/betaTesters': [{ attributes: { email: 'someone@example.com', firstName: 'Someone', state: 'INVITED' } }],
      'betaGroups/G/builds': [],
      builds: [{ id: 'B', attributes: { version: '7.1', processingState: 'VALID' } }],
      'builds/B/buildBetaDetail': { attributes: { internalBuildState: 'READY_FOR_BETA_TESTING', externalBuildState: 'READY_FOR_BETA_SUBMISSION' } },
      users: [{ id: 'U', attributes: { username: 'someone@example.com', roles: ['ADMIN'], allAppsVisible: true } }],
      userInvitations: [{ attributes: { email: 'other@example.com' } }],
    };
    const text = (await status(async (path) => answers[path])).join('\n');
    expect(text).toContain('group internal, all builds: true, testers: INVITED, builds: none');
    expect(text).toContain('team invitations not accepted yet: 1');
    expect(text).not.toMatch(/example\.com|Someone|Secret/);
  });

  it('signs a short-lived ES256 token', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwt = token({ key: privateKey.export({ type: 'pkcs8', format: 'pem' }), id: 'KEY', issuer: 'ISS' }, 1000);
    const [head, body, sig] = jwt.split('.');
    const read = (s) => JSON.parse(Buffer.from(s, 'base64url'));
    expect(read(head)).toEqual({ alg: 'ES256', kid: 'KEY', typ: 'JWT' });
    expect(read(body)).toEqual({ iss: 'ISS', iat: 1000, exp: 1600, aud: 'appstoreconnect-v1' });
    expect(verify('sha256', Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))).toBe(true);
  });
});

describe('nightly TestFlight workflow', () => {
  it('runs nightly and by hand, on the image with the Xcode the iPhone Duo needs', () => {
    expect(workflow).toMatch(/^ {4}- cron: '\d+ \d+ \* \* \*'/m);
    expect(workflow).toMatch(/^ {2}workflow_dispatch:/m);
    expect(workflow).toMatch(/^ {4}runs-on: xcode-27$/m);
    expect(workflow).not.toMatch(/macos-26/);
  });

  it('builds with the newest released Xcode on the image, no beta or release candidate', () => {
    const step = workflow.match(/- name: Select the newest Xcode\n {8}run: \|\n((?: {10}.*\n)+)/)[1];
    const root = mkdtempSync(join(tmpdir(), 'mv-xcode-'));
    try {
      for (const name of ['Xcode_27.app', 'Xcode_27.1.app', 'Xcode_27.2_beta_3.app', 'Xcode_27.3_Release_Candidate.app']) mkdirSync(join(root, name));
      symlinkSync(join(root, 'Xcode_27.2_beta_3.app'), join(root, 'Xcode_27.2.app'));
      const run = spawnSync('bash', ['-c', `sudo() { echo "$*"; }; xcodebuild() { :; }\n${step.replaceAll('/Applications', root)}`], { encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain(`xcode-select -s ${realpathSync(root)}/Xcode_27.1.app`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('tries twice a night, and skips a commit that a scheduled run already built', () => {
    expect(workflow.match(/^ {4}- cron:/gm)).toHaveLength(2);
    expect(workflow).toContain('runs?event=schedule&status=success');
    expect(workflow).toMatch(/group: nightly-testflight\n {2}cancel-in-progress: false/);
  });

  it('asks Apple for the app before it compiles anything', () => {
    expect(workflow.indexOf('testflight.mjs check')).toBeGreaterThan(0);
    expect(workflow.indexOf('testflight.mjs check')).toBeLessThan(workflow.indexOf('npm ci'));
  });
});
