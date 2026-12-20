import test from 'node:test';
import assert from 'node:assert/strict';
import { controls, differences } from './inventory.mjs';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCatalog, lostControls, scaffold, validateJourney } from './check.mjs';

test('a control added to an existing screen or module changes its contract', () => {
  const existing = controls('<div><Button onClick={save}/></div>');
  assert.deepEqual(existing, controls('<div className="changed"><Button onClick={save}/></div>'));
  for (const node of [
    '<Button onClick={save}/>',
    '<input/>',
    '<span onPress={edit}/>',
    '<ToggleSwitch/>',
    '<SettingsView/>',
  ]) {
    assert.notDeepEqual(existing, controls('<div><Button onClick={save}/>' + node + '</div>'));
  }
  assert.deepEqual(differences({ A: '1' }, { A: '2', B: '3' }), ['A', 'B']);
});
test('a module with fewer controls than the baseline is reported until the baseline records it', () => {
  assert.equal(lostControls({ A: '30-x', B: '2-y' }, { A: '17-z', B: '3-w' }).length, 1);
  assert.match(lostControls({ A: '30-x' }, { A: '17-z' })[0], /^A lost controls \(30 -> 17\)/);
  assert.deepEqual(lostControls({ A: '17-z' }, { A: '17-z' }), []);
});
// The gallery must render shipped components. A prototype file named like a
// src/ui/mail file is a fork unless it only re-exports the shipped module.
const reviewedForks = {
  // The gallery simulates offline download progress in its own settings store;
  // production MobileStorage is covered by tests/e2e/phone-storage.mjs instead.
  'MobileStorage.jsx': true,
  'mobileStorage.css': true,
  // Production import goes through the phone engine (mobile.transfer.import, reloadAccounts),
  // which the desktop gallery backend does not provide.
  'MobileImport.jsx': true,
  'mobileImport.css': true,
};
test('no prototype file shadows a shared mail component', () => {
  const shipped = new Set(readdirSync('src/ui/mail'));
  for (const name of readdirSync('prototypes/desktop')) {
    if (!shipped.has(name) || reviewedForks[name]) continue;
    const source = readFileSync(join('prototypes/desktop', name), 'utf8').trim();
    assert.equal(source, "export * from '../../src/ui/mail/" + name + "';", 'prototypes/desktop/' + name + ' forks src/ui/mail/' + name);
  }
  for (const name of Object.keys(reviewedForks)) assert(shipped.has(name), 'Stale reviewed fork ' + name);
});
test('a new scenario needs actions and an observable result on both platforms', () => {
  const valid = {
    route: 'thread=none',
    steps: [{ action: 'click', selector: 'button' }],
    expect: { selector: 'dialog', state: 'visible' },
  };
  validateJourney({ desktop: valid, mobile: valid });
  for (const only of [['iphone'], ['android-typo']]) {
    const mobile = { ...valid, steps: [{ ...valid.steps[0], only }] };
    assert.throws(() => validateJourney({ desktop: valid, mobile }), /layout|interaction/);
  }
  for (const platform of ['desktop', 'mobile'])
    for (const broken of [
      undefined,
      { ...valid, route: '' },
      { ...valid, steps: [] },
      { ...valid, expect: {} },
    ]) {
      assert.throws(
        () => validateJourney({ desktop: valid, mobile: valid, [platform]: broken }),
        new RegExp(platform),
      );
    }
});
test('a missing route, mismatched key, duplicate ID or stale setting blocks the run', () => {
  const items = new Map([['setting/theme', 'settings=appearance']]);
  const row = { key: 'theme', id: 'S1', action: 'settings=appearance&label=theme' };
  checkCatalog(items, [row], [row]);
  for (const bad of [
    { ...row, action: '' },
    { ...row, key: 'font' },
    { ...row, action: 'settings=appearance&section=other&label=theme' },
    { ...row, action: 'settings=appearance&label=other' },
    { ...row, action: 'settings=other&label=theme' },
  ])
    assert.throws(() => checkCatalog(items, [row], [bad]));
  assert.throws(() => checkCatalog(items, [row, row], [row, row]));
  assert.throws(() => checkCatalog(new Map(), [row], [row]));
});

test('sync writes both paths, fails closed, and never overwrites a hand-written test', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mailvault-cases-'));
  try {
    const changes = new Map([['setting/pin', 'settings=mail-preferences']]);
    const issues = [];
    scaffold(changes, issues, { directory });
    assert.equal(issues.length, 1);
    assert.deepEqual(readdirSync(directory), []);
    scaffold(changes, issues, { directory, sync: true });
    const files = readdirSync(directory);
    assert.equal(files.length, 1);
    const file = join(directory, files[0]);
    const entry = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(entry.covers, Object.fromEntries(changes));
    assert.deepEqual(entry.desktop, entry.mobile);
    assert.throws(() => validateJourney(entry), /desktop/);
    entry.desktop.steps[0].selector = '[data-testid=pin]';
    entry.desktop.expect.selector = '[data-testid=pinned]';
    assert.throws(() => validateJourney(entry), /mobile/);
    writeFileSync(file, JSON.stringify(entry));
    scaffold(changes, [], { directory, sync: true });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), entry);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
