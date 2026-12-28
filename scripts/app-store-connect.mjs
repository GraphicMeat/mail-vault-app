#!/usr/bin/env node
// Talks to App Store Connect for the TestFlight and App Store workflows. No dependencies, so it runs before `npm ci`.
//   node scripts/app-store-connect.mjs next-version             the version after package.json's
//   node scripts/app-store-connect.mjs check                    the key works and the iOS app record exists
//   node scripts/app-store-connect.mjs status                   who can test what; no names or addresses, the log is public
//   node scripts/app-store-connect.mjs wait <version> <build>   until Apple has processed that build, then
//                                                        give it to the internal testers
//   node scripts/app-store-connect.mjs uploaded <version> <build> <IOS|MAC_OS>   the same wait, no testers
//   node scripts/app-store-connect.mjs submit <version> <build> <IOS|MAC_OS>     send that build to App Review
//   node scripts/app-store-connect.mjs mac-profile <certificate serial> <file>   the Mac App Store profile, made if missing
//   node scripts/app-store-connect.mjs subscription-art   the pictures in store/apple-subscriptions onto the subscriptions
//   node scripts/app-store-connect.mjs subscription-texts their names and descriptions in each language (texts.json there)
// Environment (all but next-version): APPLE_API_KEY (key id), APPLE_API_ISSUER, APPLE_API_KEY_PATH (.p8 file).
import { sign } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const BUNDLE_ID = 'com.mailvault.app';
const API = 'https://api.appstoreconnect.apple.com';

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

/** One API call. Apple answers 500 now and then (often right after a DELETE), so those get two more tries. */
export async function call(path, params, body, method = body ? 'POST' : 'GET', pause = 5000, tries = 3) {
  const { APPLE_API_KEY: id, APPLE_API_ISSUER: issuer, APPLE_API_KEY_PATH: file } = process.env;
  const res = await fetch(`${API}/${path.startsWith('v2/') ? '' : 'v1/'}${path}?${new URLSearchParams(params)}`, {
    method,
    headers: { Authorization: `Bearer ${token({ key: readFileSync(file, 'utf8'), id, issuer })}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (res.status >= 500 && tries > 1) {
    await new Promise((done) => setTimeout(done, pause));
    return call(path, params, body, method, pause * 3, tries - 1);
  }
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

/** The store/apple folder for one of Apple's locales: en-GB reads en, zh-Hans reads zh-Hans. */
export const notesFolder = (locale, folders) => folders.find((f) => f === locale) ?? folders.find((f) => f === locale.split('-')[0]);

const EDITABLE = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY'];

/** Puts the build on its App Store version and sends that to App Review. Never releases: that stays a button. */
export async function submit({ app, version, build, platform }, api = call, notes = releaseNotes) {
  const versions = await api(`apps/${app.id}/appStoreVersions`, { 'filter[platform]': platform, limit: 50 });
  const same = versions.find((v) => v.attributes.versionString === version);
  if (same && !EDITABLE.includes(same.attributes.appStoreState)) throw new Error(`${version} is already ${same.attributes.appStoreState}`);
  // Apple keeps one open version per platform: take it over rather than add a second.
  let target = same ?? versions.find((v) => EDITABLE.includes(v.attributes.appStoreState));
  const attributes = { versionString: version, releaseType: 'MANUAL' };
  if (target) {
    await api(`appStoreVersions/${target.id}`, {}, { data: { type: 'appStoreVersions', id: target.id, attributes } }, 'PATCH');
  } else {
    target = await api('appStoreVersions', {}, { data: {
      type: 'appStoreVersions', attributes: { ...attributes, platform }, relationships: { app: { data: { type: 'apps', id: app.id } } },
    } });
  }
  await api(`appStoreVersions/${target.id}/relationships/build`, {}, { data: { type: 'builds', id: build.id } }, 'PATCH');
  // The first version of an app has no "What's New".
  if (versions.some((v) => v.id !== target.id)) {
    for (const l of await api(`appStoreVersions/${target.id}/appStoreVersionLocalizations`, {})) {
      const whatsNew = notes(l.attributes.locale);
      if (whatsNew) await api(`appStoreVersionLocalizations/${l.id}`, {}, { data: { type: 'appStoreVersionLocalizations', id: l.id, attributes: { whatsNew } } }, 'PATCH');
    }
  }
  const open = await api('reviewSubmissions', { 'filter[app]': app.id, 'filter[platform]': platform, 'filter[state]': 'READY_FOR_REVIEW' });
  const review = open[0] ?? await api('reviewSubmissions', {}, { data: {
    type: 'reviewSubmissions', attributes: { platform }, relationships: { app: { data: { type: 'apps', id: app.id } } },
  } });
  const items = open[0] ? await api(`reviewSubmissions/${review.id}/items`, { include: 'appStoreVersion' }) : [];
  if (!items.some((i) => i.relationships?.appStoreVersion?.data?.id === target.id)) {
    await api('reviewSubmissionItems', {}, { data: { type: 'reviewSubmissionItems', relationships: {
      reviewSubmission: { data: { type: 'reviewSubmissions', id: review.id } },
      appStoreVersion: { data: { type: 'appStoreVersions', id: target.id } },
    } } });
  }
  await api(`reviewSubmissions/${review.id}`, {}, { data: { type: 'reviewSubmissions', id: review.id, attributes: { submitted: true } } }, 'PATCH');
}

const ART = 'store/apple-subscriptions';
const artFile = (name) => (existsSync(`${ART}/${name}`) ? readFileSync(`${ART}/${name}`) : null);

/** Reserves, uploads and commits one picture. */
async function putAsset(path, bytes, fileName, relationships, api, put) {
  const type = path.replace('v2/', '');
  const asset = await api(path, {}, { data: { type, attributes: { fileName, fileSize: bytes.length }, relationships } });
  for (const op of asset.attributes.uploadOperations) {
    const headers = Object.fromEntries(op.requestHeaders.map((h) => [h.name, h.value]));
    const res = await put(op.url, { method: op.method, headers, body: bytes.subarray(op.offset, op.offset + op.length) });
    if (!res.ok) throw new Error(`Apple answered ${res.status} for the upload of ${fileName}`);
  }
  await api(`${path}/${asset.id}`, {}, { data: { type, id: asset.id, attributes: { uploaded: true } } }, 'PATCH');
}

/**
 * The store image (`yearly.png`, `monthly.png`) of each subscription and the screenshot App Review
 * asks for (`review.png`), replacing what is there. A subscription with no open version keeps its image.
 */
export async function subscriptionArt(app, api = call, file = artFile, put = fetch) {
  const lines = [];
  for (const group of await api(`apps/${app.id}/subscriptionGroups`, {})) {
    for (const sub of await api(`subscriptionGroups/${group.id}/subscriptions`, {})) {
      const name = sub.attributes.productId.split('.').pop();
      const done = [];
      const image = file(`${name}.png`);
      const open = (await api(`subscriptions/${sub.id}/versions`, {})).find((v) => v.attributes.state === 'PREPARE_FOR_SUBMISSION');
      if (image && open) {
        for (const old of await api(`subscriptionVersions/${open.id}/images`, {})) await api(`v2/subscriptionImages/${old.id}`, {}, undefined, 'DELETE');
        await putAsset('v2/subscriptionImages', image, `${name}.png`, { version: { data: { type: 'subscriptionVersions', id: open.id } } }, api, put);
        done.push('image');
      }
      const shot = file('review.png');
      if (shot) {
        const old = await api(`subscriptions/${sub.id}/appStoreReviewScreenshot`, {});
        if (old) await api(`subscriptionAppStoreReviewScreenshots/${old.id}`, {}, undefined, 'DELETE');
        await putAsset('subscriptionAppStoreReviewScreenshots', shot, 'review.png', { subscription: { data: { type: 'subscriptions', id: sub.id } } }, api, put);
        done.push('review screenshot');
      }
      lines.push(`${name}: ${done.join(' and ') || 'nothing'} uploaded`);
    }
  }
  return lines;
}

const textsFile = () => JSON.parse(readFileSync(`${ART}/texts.json`, 'utf8'));

/** The texts of one version in each language: added, or changed where they differ. Other languages stay. */
async function putTexts(type, version, wanted, api) {
  const there = await api(`${version.type}/${version.id}/localizations`, { limit: 50 });
  const lines = [];
  for (const [locale, attributes] of Object.entries(wanted)) {
    const old = there.find((l) => l.attributes.locale === locale);
    if (old && Object.entries(attributes).every(([k, v]) => old.attributes[k] === v)) continue;
    if (old) await api(`v2/${type}/${old.id}`, {}, { data: { type, id: old.id, attributes } }, 'PATCH');
    else await api(`v2/${type}`, {}, { data: { type, attributes: { locale, ...attributes }, relationships: { version: { data: { type: version.type, id: version.id } } } } });
    lines.push(locale);
  }
  const kept = there.filter((l) => !lines.includes(l.attributes.locale));
  return [`  put: ${lines.join(', ') || 'nothing'}`, ...kept.map(({ attributes: a }) => `  has ${a.locale}: ${[a.name, a.description].filter(Boolean).join(' | ')}`)];
}

/**
 * The name and description of each subscription, and the group's name, in each language of
 * `store/apple-subscriptions/texts.json`. Only a version still open for editing is changed.
 */
export async function subscriptionTexts(app, api = call, texts = textsFile()) {
  const pick = (part) => Object.fromEntries(Object.entries(texts).map(([locale, t]) => [locale, t[part]]));
  const lines = [];
  const put = async (name, type, versionType, versions, part) => {
    const open = versions.find((v) => v.attributes.state === 'PREPARE_FOR_SUBMISSION');
    lines.push(open ? name : `${name}: no version open for editing`);
    if (open) lines.push(...await putTexts(type, { id: open.id, type: versionType }, pick(part), api));
  };
  for (const group of await api(`apps/${app.id}/subscriptionGroups`, {})) {
    await put('group', 'subscriptionGroupLocalizations', 'subscriptionGroupVersions', await api(`subscriptionGroups/${group.id}/versions`, {}), 'group');
    for (const sub of await api(`subscriptionGroups/${group.id}/subscriptions`, {})) {
      const name = sub.attributes.productId.split('.').pop();
      await put(name, 'subscriptionLocalizations', 'subscriptionVersions', await api(`subscriptions/${sub.id}/versions`, {}), name);
    }
  }
  return lines;
}

function releaseNotes(locale) {
  const folder = notesFolder(locale, readdirSync('store/apple'));
  const file = `store/apple/${folder}/release_notes.txt`;
  return folder && existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
}

/** The base64 of a Mac App Store profile that holds the certificate with this serial. */
export async function macProfile(serial, api = call, now = Date.now()) {
  const plain = (s) => s.toUpperCase().replace(/^0+/, '');
  const certificate = (await api('certificates', { limit: 200 })).find((c) => plain(c.attributes.serialNumber) === plain(serial));
  if (!certificate) throw new Error('App Store Connect does not list the Apple Distribution certificate in the secret (revoked or expired?)');
  const bundle = (await api('bundleIds', { 'filter[identifier]': BUNDLE_ID })).find((b) => b.attributes.identifier === BUNDLE_ID);
  if (!bundle) throw new Error(`no App ID ${BUNDLE_ID} in the developer account`);
  for (const p of await api(`bundleIds/${bundle.id}/profiles`, { limit: 200 })) {
    if (p.attributes.profileType !== 'MAC_APP_STORE' || p.attributes.profileState !== 'ACTIVE') continue;
    if ((await api(`profiles/${p.id}/certificates`, {})).some((c) => c.id === certificate.id)) return p.attributes.profileContent;
  }
  const made = await api('profiles', {}, { data: {
    type: 'profiles',
    attributes: { name: `MailVault Mac App Store ${new Date(now).toISOString().slice(0, 16)}`, profileType: 'MAC_APP_STORE' },
    relationships: {
      bundleId: { data: { type: 'bundleIds', id: bundle.id } },
      certificates: { data: [{ type: 'certificates', id: certificate.id }] },
    },
  } });
  return made.attributes.profileContent;
}

/** The build once Apple has processed it. */
async function processed(app, version, build, platform) {
  const deadline = Date.now() + 45 * 60_000;
  while (Date.now() < deadline) {
    let builds = [];
    try {
      builds = await get('builds', {
        'filter[app]': app.id, 'filter[version]': build, 'filter[preReleaseVersion.version]': version, 'filter[preReleaseVersion.platform]': platform,
      });
    } catch (e) {
      console.log(`retrying: ${e.message}`);
    }
    const outcome = buildOutcome(builds);
    if (outcome === 'ready') return builds[0];
    if (outcome === 'refused') throw new Error(`Apple refused ${version} (${build}); the reason is in the mail it sent and in App Store Connect`);
    console.log('Apple is still processing the build');
    await new Promise((r) => setTimeout(r, 60_000));
  }
  throw new Error(`Apple did not finish ${version} (${build}) in 45 minutes; check App Store Connect`);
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

async function main([command, version, build, platform = 'IOS']) {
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
  } else if (['wait', 'uploaded', 'submit'].includes(command) && version && build) {
    const app = await findApp();
    const ready = await processed(app, version, build, platform);
    console.log(`App Store Connect has ${version} (${build})`);
    if (command === 'wait') await deliver(app, ready);
    if (command === 'submit') {
      await submit({ app, version, build: ready, platform });
      console.log(`${version} (${build}) is with App Review. Once approved, press Release in App Store Connect`);
    }
  } else if (command === 'subscription-art') {
    console.log((await subscriptionArt(await findApp())).join('\n'));
  } else if (command === 'subscription-texts') {
    console.log((await subscriptionTexts(await findApp())).join('\n'));
  } else if (command === 'mac-profile' && version && build) {
    writeFileSync(build, Buffer.from(await macProfile(version), 'base64'));
  } else {
    throw new Error('usage: app-store-connect.mjs next-version | check | status | subscription-art | subscription-texts | wait | uploaded | submit <version> <build> [platform] | mac-profile <serial> <file>');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`::error::${e.message}`); process.exit(1); });
}
