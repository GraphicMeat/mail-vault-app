import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { buildOutcome, call, groupsToAdd, macProfile, nextPatch, notesFolder, status, submit, subscriptionArt, subscriptionTexts, token } from '../../scripts/app-store-connect.mjs';

const workflow = readFileSync('.github/workflows/nightly-testflight.yml', 'utf8');

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('TestFlight helper', () => {
  it('asks Apple again after a 500, and gives up after three', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asc-'));
    writeFileSync(join(dir, 'key.p8'), generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
    vi.stubEnv('APPLE_API_KEY_PATH', join(dir, 'key.p8'));
    const answers = [500, 201];
    const fetch = vi.fn(async () => new Response('{"data":{"id":"1"}}', { status: answers.shift() ?? 500 }));
    vi.stubGlobal('fetch', fetch);
    expect(await call('x', {}, { data: {} }, 'POST', 0)).toEqual({ id: '1' });
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockClear();
    await expect(call('x', {}, undefined, 'GET', 0)).rejects.toThrow('answered 500');
    expect(fetch).toHaveBeenCalledTimes(3);
    rmSync(dir, { recursive: true });
  });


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

// Answers each call from a list of [method path, data] and records what was sent.
function fakeApi(answers) {
  const sent = [];
  const api = async (path, params, body, method = body ? 'POST' : 'GET') => {
    if (body) sent.push([`${method} ${path}`, body.data]);
    const hit = answers.find(([key]) => key === `${method} ${path}`);
    if (!hit && method === 'GET') throw new Error(`unexpected ${path}`);
    return hit?.[1] ?? null;
  };
  return { api, sent };
}
const version = (id, versionString, appStoreState) => ({ id, attributes: { versionString, appStoreState } });
const job = { app: { id: 'APP' }, version: '2.29.0', build: { id: 'BUILD' }, platform: 'IOS' };
const review = [['GET reviewSubmissions', []], ['POST reviewSubmissions', { id: 'R' }]];

describe('sending a version to App Review', () => {
  it('creates the version, attaches the build, submits, and leaves the release to a person', async () => {
    const { api, sent } = fakeApi([
      ['GET apps/APP/appStoreVersions', [version('OLD', '2.28.2', 'READY_FOR_SALE')]],
      ['POST appStoreVersions', { id: 'V' }],
      ['GET appStoreVersions/V/appStoreVersionLocalizations', [{ id: 'L', attributes: { locale: 'en-US' } }]],
      ...review,
    ]);
    await submit(job, api, () => 'news');
    expect(sent.map(([call]) => call)).toEqual([
      'POST appStoreVersions', 'PATCH appStoreVersions/V/relationships/build', 'PATCH appStoreVersionLocalizations/L',
      'POST reviewSubmissions', 'POST reviewSubmissionItems', 'PATCH reviewSubmissions/R',
    ]);
    expect(sent[0][1].attributes).toEqual({ versionString: '2.29.0', releaseType: 'MANUAL', platform: 'IOS' });
    expect(sent[1][1]).toEqual({ type: 'builds', id: 'BUILD' });
    expect(sent[5][1].attributes).toEqual({ submitted: true });
  });

  it('takes over the open version, and gives a first version no release notes', async () => {
    const { api, sent } = fakeApi([['GET apps/APP/appStoreVersions', [version('V', '1.0', 'PREPARE_FOR_SUBMISSION')]], ...review]);
    await submit(job, api, () => 'news');
    expect(sent[0][0]).toBe('PATCH appStoreVersions/V');
    expect(sent.some(([call]) => /Localizations|POST appStoreVersions/.test(call))).toBe(false);
  });

  it('refuses a version that is in review or on sale', async () => {
    const { api, sent } = fakeApi([['GET apps/APP/appStoreVersions', [version('V', '2.29.0', 'IN_REVIEW')]]]);
    await expect(submit(job, api)).rejects.toThrow('already IN_REVIEW');
    expect(sent).toEqual([]);
  });

  it('finds the notes for each Apple locale', () => {
    const folders = ['de', 'en', 'pt-BR', 'zh-Hans'];
    expect(['en-US', 'de-DE', 'pt-BR', 'zh-Hans', 'sv'].map((l) => notesFolder(l, folders))).toEqual(['en', 'de', 'pt-BR', 'zh-Hans', undefined]);
  });
});

describe('subscription pictures', () => {
  const reservation = (id) => ({ id, attributes: { uploadOperations: [
    { method: 'PUT', url: `https://up/${id}/1`, offset: 0, length: 2, requestHeaders: [{ name: 'Content-Type', value: 'image/png' }] },
    { method: 'PUT', url: `https://up/${id}/2`, offset: 2, length: 1, requestHeaders: [] },
  ] } });
  const base = [
    ['GET apps/APP/subscriptionGroups', [{ id: 'G' }]],
    ['GET subscriptionGroups/G/subscriptions', [{ id: 'S', attributes: { productId: 'com.mailvault.app.premium.yearly' } }]],
    ['GET subscriptions/S/versions', [{ id: 'OLD', attributes: { state: 'APPROVED' } }, { id: 'V', attributes: { state: 'PREPARE_FOR_SUBMISSION' } }]],
    ['POST v2/subscriptionImages', reservation('I')],
    ['POST subscriptionAppStoreReviewScreenshots', reservation('R')],
  ];
  const art = (file) => (['yearly.png', 'review.png'].includes(file) ? Buffer.from('abc') : null);

  it('uploads the image to the open version and the review screenshot to the subscription', async () => {
    const { api, sent } = fakeApi([...base, ['GET subscriptionVersions/V/images', []], ['GET subscriptions/S/appStoreReviewScreenshot', null]]);
    const puts = [];
    const lines = await subscriptionArt({ id: 'APP' }, api, art, async (url, o) => { puts.push([url, o.method, String(o.body)]); return { ok: true }; });
    expect(sent.map(([call]) => call)).toEqual([
      'POST v2/subscriptionImages', 'PATCH v2/subscriptionImages/I',
      'POST subscriptionAppStoreReviewScreenshots', 'PATCH subscriptionAppStoreReviewScreenshots/R',
    ]);
    expect(sent[0][1]).toEqual({ type: 'subscriptionImages', attributes: { fileName: 'yearly.png', fileSize: 3 }, relationships: { version: { data: { type: 'subscriptionVersions', id: 'V' } } } });
    expect(sent[2][1].relationships).toEqual({ subscription: { data: { type: 'subscriptions', id: 'S' } } });
    expect(sent[1][1].attributes).toEqual({ uploaded: true });
    expect(puts.slice(0, 2)).toEqual([['https://up/I/1', 'PUT', 'ab'], ['https://up/I/2', 'PUT', 'c']]);
    expect(lines).toEqual(['yearly: image and review screenshot uploaded']);
  });

  it('replaces what is there, so a changed picture reaches the store', async () => {
    const { api, sent } = fakeApi([...base, ['GET subscriptionVersions/V/images', [{ id: 'I0' }]], ['GET subscriptions/S/appStoreReviewScreenshot', { id: 'R0' }]]);
    const gone = [];
    const spy = (path, params, body, method) => { if (method === 'DELETE') gone.push(path); return api(path, params, body, method); };
    await subscriptionArt({ id: 'APP' }, spy, art, async () => ({ ok: true }));
    expect(gone).toEqual(['v2/subscriptionImages/I0', 'subscriptionAppStoreReviewScreenshots/R0']);
    expect(sent).toHaveLength(4);
  });

  it('stops when Apple does not take the bytes, and never commits them', async () => {
    const { api, sent } = fakeApi([...base, ['GET subscriptionVersions/V/images', []]]);
    await expect(subscriptionArt({ id: 'APP' }, api, art, async () => ({ ok: false, status: 403 }))).rejects.toThrow('403');
    expect(sent.map(([call]) => call)).toEqual(['POST v2/subscriptionImages']);
  });
});

describe('subscription texts', () => {
  const texts = JSON.parse(readFileSync('store/apple-subscriptions/texts.json', 'utf8'));

  it('adds a missing language, corrects a different one, and leaves the rest', async () => {
    const { api, sent } = fakeApi([
      ['GET apps/APP/subscriptionGroups', [{ id: 'G' }]],
      ['GET subscriptionGroups/G/versions', [{ id: 'GV', attributes: { state: 'APPROVED' } }]],
      ['GET subscriptionGroups/G/subscriptions', [{ id: 'S', attributes: { productId: 'com.mailvault.app.premium.yearly' } }]],
      ['GET subscriptions/S/versions', [{ id: 'V', attributes: { state: 'PREPARE_FOR_SUBMISSION' } }]],
      ['GET subscriptionVersions/V/localizations', [{ id: 'L1', attributes: { locale: 'en-US', name: 'Yearly', description: 'All' } }, { id: 'L2', attributes: { locale: 'it', name: 'Old', description: 'Tutto' } }]],
    ]);
    const yearly = (name, description) => ({ group: { name: 'P' }, yearly: { name, description } });
    const lines = await subscriptionTexts({ id: 'APP' }, api, { 'en-US': yearly('Yearly', 'All'), it: yearly('Annuale', 'Tutto'), ja: yearly('年額', 'すべて') });
    expect(sent).toEqual([
      ['PATCH v2/subscriptionLocalizations/L2', { type: 'subscriptionLocalizations', id: 'L2', attributes: { name: 'Annuale', description: 'Tutto' } }],
      ['POST v2/subscriptionLocalizations', { type: 'subscriptionLocalizations', attributes: { locale: 'ja', name: '年額', description: 'すべて' }, relationships: { version: { data: { type: 'subscriptionVersions', id: 'V' } } } }],
    ]);
    expect(lines).toContain('group: no version open for editing');
  });

  it('every language names both plans within Apple\'s lengths', () => {
    expect(Object.keys(texts)).toHaveLength(9);
    for (const t of Object.values(texts)) for (const plan of [t.yearly, t.monthly]) {
      expect(plan.name.length).toBeLessThanOrEqual(30);
      expect(plan.description.length).toBeLessThanOrEqual(45);
    }
  });
});

describe('Mac App Store profile', () => {
  const base = [
    ['GET certificates', [{ id: 'C', attributes: { serialNumber: '0AB1' } }]],
    ['GET bundleIds', [{ id: 'B', attributes: { identifier: 'com.mailvault.app' } }]],
  ];
  const profile = { id: 'P', attributes: { profileType: 'MAC_APP_STORE', profileState: 'ACTIVE', profileContent: 'old' } };

  it('reuses an active one with this certificate, whatever case the serial has', async () => {
    const { api, sent } = fakeApi([...base, ['GET bundleIds/B/profiles', [profile]], ['GET profiles/P/certificates', [{ id: 'C' }]]]);
    expect(await macProfile('ab1', api)).toBe('old');
    expect(sent).toEqual([]);
  });

  it('makes one when the only one is for another certificate', async () => {
    const { api, sent } = fakeApi([...base, ['GET bundleIds/B/profiles', [profile]], ['GET profiles/P/certificates', [{ id: 'X' }]],
      ['POST profiles', { attributes: { profileContent: 'new' } }]]);
    expect(await macProfile('0AB1', api)).toBe('new');
    expect(sent[0][1].relationships.certificates.data).toEqual([{ type: 'certificates', id: 'C' }]);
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
    expect(workflow.indexOf('app-store-connect.mjs check')).toBeGreaterThan(0);
    expect(workflow.indexOf('app-store-connect.mjs check')).toBeLessThan(workflow.indexOf('npm ci'));
  });
});

describe('App Store workflow', () => {
  const store = readFileSync('.github/workflows/release-appstore.yml', 'utf8');

  it('builds the iPhone app on the same Xcode as the nightly', () => {
    const select = (y) => y.match(/- name: Select the newest Xcode\n {8}run: \|\n(?: {10}.*\n)+/)[0];
    expect(select(store)).toBe(select(workflow));
    expect(store).toMatch(/^ {2}iphone:\n(?:(?: {4}.*)?\n)*? {4}runs-on: xcode-27$/m);
  });

  it('neither uploads nor submits unless asked', () => {
    for (const input of ['upload', 'submit', 'testflight']) {
      expect(store).toMatch(new RegExp(`^ {6}${input}:\\n(?: {8}.*\\n)*? {8}default: false$`, 'm'));
    }
    expect(store.match(/--upload-app/g)).toHaveLength(2);
    expect(store.match(/- name: Upload to App Store Connect\n {8}if: inputs\.upload(?: \|\| inputs\.testflight)?$/gm)).toHaveLength(2);
    // Only the Mac has the TestFlight way in, and it can never submit.
    expect(store).toContain('[ "$PLATFORM" != mac ] || [ "$UPLOAD" = true ] || [ "$SUBMIT" = true ]');
  });

  it('uploads only from the tag of the version it ships', () => {
    expect(store).toContain('"$GITHUB_REF" != "refs/tags/v$version"');
  });

  it('looks for the Mac build where the workspace puts it', () => {
    expect(readFileSync('scripts/build-appstore.sh', 'utf8')).not.toContain('src-tauri/target');
  });
});

describe('the scheduled iPhone nightly', () => {
  const HEAD = 'a'.repeat(40);
  const script = /id: gate\n[\s\S]*?run: \|\n((?: {10}.*\n|\n)+)/.exec(workflow)[1].replace(/^ {10}/gm, '');
  const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z');
  /** Runs the gate against a GitHub whose last good scheduled run is `last`. */
  const gate = (last, event = 'schedule') => {
    const bin = mkdtempSync(join(tmpdir(), 'mv-gate-'));
    try {
      const body = JSON.stringify({ workflow_runs: last ? [last] : [] });
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\nwhile [ "$1" != --jq ]; do shift; done\nprintf '%s' '${body}' | jq -r "$2"\n`, { mode: 0o755 });
      const run = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_EVENT_NAME: event, GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: HEAD, GITHUB_OUTPUT: join(bin, 'out'),
      } });
      expect(run.status, run.stderr).toBe(0);
      return run.stdout.trim();
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  };

  it('builds once a night, even when main moved between the two tries', () => {
    expect(gate({ head_sha: 'b'.repeat(40), created_at: hoursAgo(5) })).toBe('changed=false');
  });

  it('builds the next night, and on the second try when the first one failed', () => {
    expect(gate({ head_sha: 'b'.repeat(40), created_at: hoursAgo(18) })).toBe('changed=true');
    expect(gate(null)).toBe('changed=true');
  });

  it('skips a night without changes, and never a build asked for by hand', () => {
    expect(gate({ head_sha: HEAD, created_at: hoursAgo(24) })).toBe('changed=false');
    expect(gate({ head_sha: HEAD, created_at: hoursAgo(1) }, 'workflow_dispatch')).toBe('changed=true');
  });
});
