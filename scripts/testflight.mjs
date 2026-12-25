#!/usr/bin/env node
// Talks to App Store Connect for the TestFlight workflow. No dependencies, so it runs before `npm ci`.
//   node scripts/testflight.mjs next-version             the version after package.json's
//   node scripts/testflight.mjs check                    the key works and the iOS app record exists
//   node scripts/testflight.mjs status                   who can test what; no names or addresses, the log is public
//   node scripts/testflight.mjs wait <version> <build>   until Apple has processed that build, then
//                                                        give it to the internal testers
// Environment (check, wait): APPLE_API_KEY (key id), APPLE_API_ISSUER, APPLE_API_KEY_PATH (.p8 file).
import { sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const BUNDLE_ID = 'com.mailvault.app';
const API = 'https://api.appstoreconnect.apple.com/v1';

export function nextPatch(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new Error(`not a release version: ${version}`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

/** What to do with the builds Apple lists for one version and build number. */
export function buildOutcome(builds) {
  const state = builds[0]?.attributes.processingState;
  if (!state || state === 'PROCESSING') return 'wait';
  return state === 'VALID' ? 'ready' : 'refused';
}

/** Internal groups without automatic distribution. External ones need Apple's review: never from here. */
export const groupsToAdd = (groups) => groups.filter((g) => g.attributes.isInternalGroup && !g.attributes.hasAccessToAllBuilds);

export function token({ key, id, issuer }, now = Math.floor(Date.now() / 1000)) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${part({ alg: 'ES256', kid: id, typ: 'JWT' })}.${part({ iss: issuer, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' })}`;
  return `${body}.${sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

async function call(path, params, body) {
  const { APPLE_API_KEY: id, APPLE_API_ISSUER: issuer, APPLE_API_KEY_PATH: file } = process.env;
  const res = await fetch(`${API}/${path}?${new URLSearchParams(params)}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token({ key: readFileSync(file, 'utf8'), id, issuer })}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`App Store Connect answered ${res.status} for ${path}: ${(await res.text()).slice(0, 500)}`);
  return res.status === 204 ? null : (await res.json()).data;
}
const get = (path, params = {}) => call(path, params);

async function deliver(app, build) {
  const groups = (await get('betaGroups', { 'filter[app]': app.id })).filter((g) => g.attributes.isInternalGroup);
  for (const g of groupsToAdd(groups)) await call(`betaGroups/${g.id}/relationships/builds`, {}, { data: [{ type: 'builds', id: build.id }] });
  console.log(groups.length ? `Internal groups with this build: ${groups.length}` : '::warning::No internal TestFlight group, so nobody is offered this build');
}

async function findApp() {
  const app = (await get('apps', { 'filter[bundleId]': BUNDLE_ID })).find((a) => a.attributes.bundleId === BUNDLE_ID);
  if (!app) throw new Error(`no app with bundle id ${BUNDLE_ID} in App Store Connect: create it there first (Apps, +, New App, iOS)`);
  return app;
}

/** Lines that say why a tester does or does not see the app. Never a name or an address. */
export async function status(api = get) {
  const lines = [];
  for (const a of await api('apps', { limit: 200 })) {
    if (/vault/i.test(a.attributes.name) || a.attributes.bundleId === BUNDLE_ID) lines.push(`app ${a.attributes.name} (${a.attributes.bundleId})`);
  }
  const app = (await api('apps', { 'filter[bundleId]': BUNDLE_ID })).find((a) => a.attributes.bundleId === BUNDLE_ID);
  if (!app) return [...lines, `no app ${BUNDLE_ID}`];
  const groups = await api('betaGroups', { 'filter[app]': app.id, limit: 200 });
  lines.push(`groups: ${groups.length}`);
  for (const g of groups) {
    const testers = await api(`betaGroups/${g.id}/betaTesters`, { limit: 200 });
    const builds = await api(`betaGroups/${g.id}/builds`, { limit: 200 });
    lines.push(`group ${g.attributes.isInternalGroup ? 'internal' : 'external'}, all builds: ${g.attributes.hasAccessToAllBuilds === true}, testers: ${testers.map((t) => t.attributes.state ?? 'unknown').join(' ') || 'none'}, builds: ${builds.map((b) => b.attributes.version).join(' ') || 'none'}`);
  }
  for (const b of await api('builds', { 'filter[app]': app.id, sort: '-uploadedDate', limit: 5 })) {
    const d = (await api(`builds/${b.id}/buildBetaDetail`)).attributes;
    lines.push(`build ${b.attributes.version}: ${b.attributes.processingState}, internal ${d.internalBuildState}, external ${d.externalBuildState}`);
  }
  for (const u of await api('users', { limit: 200 })) {
    const sees = u.attributes.allAppsVisible || (await api(`users/${u.id}/visibleApps`, { limit: 200 })).some((a) => a.id === app.id);
    lines.push(`team member ${u.attributes.roles.join('+')}, sees the app: ${sees}`);
  }
  lines.push(`team invitations not accepted yet: ${(await api('userInvitations', { limit: 200 })).length}`);
  return lines;
}

async function main([command, version, build]) {
  if (command === 'next-version') {
    console.log(nextPatch(JSON.parse(readFileSync('package.json', 'utf8')).version));
  } else if (command === 'check') {
    const app = await findApp();
    const groups = await get('betaGroups', { 'filter[app]': app.id });
    console.log(`App Store Connect app: ${app.attributes.name}`);
    if (!groups.some((g) => g.attributes.isInternalGroup)) {
      console.log('::warning::No internal TestFlight group: the build uploads, but nobody is offered it until a group with testers exists');
    }
  } else if (command === 'status') {
    console.log((await status()).join('\n'));
  } else if (command === 'wait' && version && build) {
    const app = await findApp();
    const deadline = Date.now() + 45 * 60_000;
    while (Date.now() < deadline) {
      let outcome = 'wait';
      let builds = [];
      try {
        builds = await get('builds', {
          'filter[app]': app.id, 'filter[version]': build, 'filter[preReleaseVersion.version]': version,
        });
        outcome = buildOutcome(builds);
      } catch (e) {
        console.log(`retrying: ${e.message}`);
      }
      if (outcome === 'ready') {
        console.log(`TestFlight has ${version} (${build})`);
        return deliver(app, builds[0]);
      }
      if (outcome === 'refused') throw new Error(`Apple refused ${version} (${build}); the reason is in the mail it sent and in App Store Connect`);
      console.log('Apple is still processing the build');
      await new Promise((r) => setTimeout(r, 60_000));
    }
    throw new Error(`Apple did not finish ${version} (${build}) in 45 minutes; check App Store Connect`);
  } else {
    throw new Error('usage: testflight.mjs next-version | check | status | wait <version> <build>');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`::error::${e.message}`); process.exit(1); });
}
