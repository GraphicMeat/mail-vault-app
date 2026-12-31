// Generate a read-only record from the four suites. Never touch the user's manual results.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { catalog, layouts, registry } from '../../../tests/ui/inventory.mjs';
import assert from 'node:assert/strict';
import { mobileComparison, mobileReason } from '../mobileComparison.js';
const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(process.argv[2] || join(here, '../.cache/review'));
const directory = resolve(process.argv[3] || tmpdir());
const labels = {
  desktop: 'Desktop',
  iphone: 'iPhone',
  ipad: 'iPad',
  'fold-closed': 'Duo folded',
  'fold-open': 'Duo open',
};
const devices = Object.keys(labels);
assert.deepEqual(devices, layouts);
const codes = ['passed', 'simulated', 'unavailable', 'partial', 'failed'];
const dataset = new Map();
for (const name of ['features', 'preferences', 'accounts', 'system']) {
  const file = join(directory, 'df98-' + name + '.json');
  for (const item of JSON.parse(readFileSync(file, 'utf8'))) {
    const key = item.device + '/' + item.id;
    assert(devices.includes(item.device), key);
    assert(codes.includes(item.status) && item.detail?.trim(), key);
    assert(!dataset.has(key), 'Duplicate ' + key);
    dataset.set(key, item);
  }
}
const { mobileSettings, problems } = await registry();
assert.deepEqual(problems,[]);
const desktop = await catalog(false);
const phone = await catalog(true);
const rows = [];
const csv = [['Device', 'ID', 'Group', 'Item', 'Result', 'What was checked', 'Try in preview', 'Mobile settings search']];
for (const [i, item] of desktop.entries()) {
  const { title, context, id } = item;
  const decision = id.startsWith('S') ? mobileSettings[item.key] : undefined;
  const outsideIndex = typeof decision === 'string' ? decision : null;
  const cells = devices.map((device) => {
    const key = device + '/' + id;
    const { status, detail: check } = dataset.get(key) || {};
    assert(status, 'Missing ' + key);
    dataset.delete(key);
    const target = device === 'desktop' ? item : phone[i];
    const reason = status === 'unavailable' && mobileReason(id);
    if (status === 'unavailable') {
      assert(device !== 'desktop' && reason?.status === 'Desktop only', 'Unexpected missing path '+key);
    }
    const detail = reason ? reason.reason + ' ' + check : check;
    const params = new URLSearchParams(target.action);
    params.set('device', device);
    params.set('review', id);
    const action = 'App/mobile.html?' + params;
    csv.push([labels[device], id, context || 'Feature', target.title, status, detail, action, decision===true?'Listed':outsideIndex||'']);
    return { status, detail, action, simulation: target.sim, title: target.title, ...(reason && { check }) };
  });
  rows.push({ title, context, id, cells, outsideIndex });
}
assert.equal(dataset.size, 0, 'Unexpected IDs ' + [...dataset.keys()].join(', '));
const totals = {};
for (const [i, d] of devices.entries()) {
  totals[d] = Object.fromEntries(codes.map((k) => [k, rows.filter((r) => r.cells[i].status === k).length]));
}
console.table(totals);
const template = readFileSync(join(here, 'report.html'), 'utf8');
const placeholder = /\/\*RESULTS\*\/\s*null/;
assert(placeholder.test(template), 'Missing report placeholder');
const extraFile = join(root, 'Journeys.json');
const journeys = existsSync(extraFile) ? JSON.parse(readFileSync(extraFile, 'utf8')) : [];
const json = JSON.stringify({ rows, labels, journeys }).replaceAll('<', '\\u003c');
mkdirSync(root, { recursive: true });
writeFileSync(
  join(root, 'Checks.html'),
  template.replace(placeholder, () => json),
);
const quote = (v) => '"' + String(v ?? '').replaceAll('"', '""') + '"';
const comparison = rows.filter((r) => mobileReason(r.id)).map((row) => ({ ...row, ...mobileReason(row.id) }));
assert.equal(comparison.length, Object.keys(mobileComparison).length, 'mobileComparison.js names a setting the catalog lacks');
for (const row of comparison) {
  for (const cell of row.cells.slice(1)) {
    if (['failed', 'partial'].includes(cell.status)) continue;
    assert.equal(
      cell.status === 'unavailable',
      row.status === 'Desktop only',
      'Review the mobile status of ' + row.id,
    );
  }
}
const mobileTemplate = readFileSync(join(here, 'mobile.html'), 'utf8');
assert(placeholder.test(mobileTemplate));
writeFileSync(
  join(root, 'Mobile.html'),
  mobileTemplate.replace(placeholder, () =>
    JSON.stringify({ rows: comparison, labels }).replaceAll('<', '\\u003c'),
  ),
);
writeFileSync(
  join(root, 'Checks.csv'),
  '\uFEFF' + csv.map((r) => r.map(quote).join(',')).join('\r\n') + '\r\n',
);
if (rows.some((r) => r.cells.some((c) => ['partial', 'failed'].includes(c.status)))) process.exitCode = 1;
