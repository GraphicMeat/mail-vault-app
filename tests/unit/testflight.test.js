import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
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
  it('runs nightly and by hand, on an image whose Xcode Apple accepts', () => {
    expect(workflow).toMatch(/^ {4}- cron: '\d+ \d+ \* \* \*'/m);
    expect(workflow).toMatch(/^ {2}workflow_dispatch:/m);
    expect(workflow).toContain('options: [macos-26, macos-26-intel]');
    expect(workflow).toContain("runs-on: ${{ inputs.runner || 'macos-26-intel' }}\n");
  });

  it('asks Apple for the app before it compiles anything', () => {
    expect(workflow.indexOf('testflight.mjs check')).toBeGreaterThan(0);
    expect(workflow.indexOf('testflight.mjs check')).toBeLessThan(workflow.indexOf('npm ci'));
  });
});
