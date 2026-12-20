import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { catalog, differences, fingerprints, layouts, registry } from './inventory.mjs';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
export function validateJourney(journey) {
  for (const platform of ['desktop', 'mobile']) {
    const path = journey[platform];
    assert(path && typeof path.route === 'string' && path.route.trim(), 'Missing ' + platform + ' path');
    assert(
      !/[?#]/.test(path.route) && !new URLSearchParams(path.route).has('device'),
      'Use query parameters without ? or device',
    );
    assert(Array.isArray(path.steps) && path.steps.length, 'Missing ' + platform + ' interactions');
    const devices = platform === 'desktop' ? ['desktop'] : layouts.slice(1);
    for (const step of path.steps) {
      if (step.only !== undefined)
        assert(
          Array.isArray(step.only) && step.only.length && step.only.every((d) => devices.includes(d)),
          'Unknown layout on ' + platform,
        );
      assert(
        step.selector?.trim() &&
          ['click', 'fill', 'select', 'press', 'check', 'uncheck'].includes(step.action),
        'Missing ' + platform + ' selector or action',
      );
      if (['fill', 'select', 'press'].includes(step.action))
        assert.equal(typeof step.value, 'string', 'Missing action value');
    }
    for (const device of devices)
      assert(
        path.steps.some((s) => !s.only || s.only.includes(device)),
        'Missing interaction on ' + device,
      );
    const effect = path.expect;
    assert(
      effect?.selector?.trim() &&
        ['visible', 'hidden', 'text', 'value', 'checked', 'unchecked', 'attribute'].includes(effect.state),
      'Missing ' + platform + ' observable effect',
    );
    if (['text', 'value', 'attribute'].includes(effect.state))
      assert.equal(typeof effect.value, 'string', 'Missing expected value');
    if (effect.state === 'attribute') assert(effect.name?.trim(), 'Missing attribute name');
  }
}

export function checkCatalog(items, desktop, phone, mobileLabels = {}) {
  const claimed = new Set(),
    ids = new Set();
  for (const [index, entry] of desktop.entries()) {
    const { id, key } = entry;
    assert(/^[MS]\d+$/.test(id) && !ids.has(id), 'Duplicate or invalid ID ' + id);
    ids.add(id);
    const name = (id.startsWith('M') ? 'feature/' : 'setting/') + key;
    assert(!claimed.has(name) && items.has(name), 'Duplicate or stale ' + name);
    claimed.add(name);
    assert(phone[index]?.id === id && phone[index]?.key === key, 'Missing mobile entry ' + name);
    for (const [platform, route] of [
      ['desktop', entry.action],
      ['mobile', phone[index].action],
    ]) {
      assert(route?.trim() && !route.includes('undefined'), 'Missing ' + platform + ' path ' + name);
      if (id.startsWith('S')) {
        const params = new URLSearchParams(route);
        const wanted = new URLSearchParams(items.get(name));
        assert.equal(params.get('settings'), wanted.get('settings'), platform + ' page ' + name);
        assert.equal(params.get('section'), wanted.get('section'), platform + ' section ' + name);
        const label = platform === 'mobile' ? mobileLabels[key] || key : key;
        assert.equal(params.get('label'), label, platform + ' target ' + name);
      }
    }
  }
  assert.equal(desktop.length, phone.length, 'Unexpected mobile entries');
  return claimed;
}

export function scaffold(deltas, problems, { sync = false, directory = 'tests/ui/cases' } = {}) {
  for (const [key, value] of deltas) {
    const id = createHash('sha256').update(key).digest('hex').slice(0, 8);
    const file = join(
      directory,
      key
        .split('/')
        .pop()
        .replace(/[^\w.-]/g, '-') +
        '-' +
        id +
        '.json',
    );
    if (sync && !existsSync(file)) {
      const route = key.startsWith('setting/') ? value + '&label=' + encodeURIComponent(key.slice(8)) : '';
      const blank = {
        route,
        steps: [{ selector: '', action: 'click' }],
        expect: { selector: '', state: 'visible' },
      };
      writeFileSync(
        file,
        JSON.stringify({ covers: { [key]: value }, desktop: blank, mobile: blank }, null, 2) + '\n',
        { flag: 'wx' },
      );
    }
    problems.push(key + ' requires desktop + mobile E2E in ' + file);
  }
}

// Fewer controls than the reviewed baseline is a loss even when a journey covers the new
// signature. It clears only when baseline.json records the smaller module.
export function lostControls(baseline, current) {
  const count = (signature) => Number(String(signature).split('-')[0]);
  return Object.entries(baseline)
    .filter(([file, signature]) => current[file] && count(current[file]) < count(signature))
    .map(
      ([file, signature]) =>
        file +
        ' lost controls (' +
        count(signature) +
        ' -> ' +
        count(current[file]) +
        '). Check both platforms still reach them, then record ' +
        current[file] +
        ' in tests/ui/baseline.json',
    );
}

export async function inspect({ sync = false } = {}) {
  const { items, problems, mobileLabels } = await registry();
  const baseline = read('tests/ui/baseline.json');
  const current = fingerprints();
  const desktop = await catalog(false);
  const known = checkCatalog(items, desktop, await catalog(true), mobileLabels);
  for (const item of items.keys()) {
    if (!known.has(item) && !item.startsWith('page/')) problems.push('Missing catalog item ' + item);
  }
  for (const item of baseline.ids) {
    if (!items.has(item)) problems.push('Stale UI item ' + item);
  }
  for (const file of Object.keys(baseline.controls)) {
    if (!current[file])
      problems.push(
        'Removed interactive module ' + file + ' — review its platform tests before retiring the entry',
      );
  }
  problems.push(...lostControls(baseline.controls, current));
  const deltas = new Map([
    ...differences(baseline.controls, current).map((path) => [path, current[path]]),
    ...[...items].filter(([key]) => !baseline.ids.includes(key)),
  ]);
  const cases = [];
  for (const filename of readdirSync('tests/ui/cases')
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    const journey = read('tests/ui/cases/' + filename);
    const { covers } = journey;
    try {
      assert(Object.keys(covers).length, 'No UI item linked');
      for (const [key, signature] of Object.entries(covers)) {
        if (!deltas.has(key)) {
          problems.push(filename + ' — stale or duplicate link ' + key);
          continue;
        }
        const expected = deltas.get(key);
        deltas.delete(key);
        if (signature !== expected) {
          problems.push(
            filename + ' — review both journeys for ' + key + ' before updating its signature to ' + expected,
          );
        }
      }
      validateJourney(journey);
      cases.push({ filename, ...journey });
    } catch (error) {
      problems.push(filename + ' — ' + error.message);
    }
  }
  scaffold(deltas, problems, { sync });
  if (problems.length)
    throw Error(
      problems.join('\n') +
        '\nRun npm run ui:sync for missing test skeletons. Complete both paths and their assertions.',
    );
  console.log(
    desktop.length +
      ' registered scenarios, ' +
      Object.keys(current).length +
      ' interactive modules, ' +
      cases.length +
      ' additional journeys.',
  );
  return cases;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await inspect({ sync: process.argv.includes('--sync') });
