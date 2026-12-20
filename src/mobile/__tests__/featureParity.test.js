// @vitest-environment node
// Desktop UI parity on the phone, over the feature manifest (src/mobile/featureParity.js). Settings
// have their own guard (settingsParity.test.js); this one covers everything else desktop draws.
//
// - Every desktop component file has a phone decision, so a new desktop screen turns this red.
// - The performance probe exercises its own modules. Production-only replacements
//   must be reachable from the shared app. check-aria-sharing also checks built chunks.
// - Every feature the phone should get (`todo`) is an expected failure: it asserts the phone renders
//   the desktop label. Building the feature flips it, and the test then asks to mark it `on`.
// - Every feature left off the phone (`skip`, `platform`) says why.
import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { analyzeSeam } from '../seam.js';
import { renderingSource, names } from '../parity.js';
import { FEATURES, STATUSES, desktopFiles, coverageGaps, featuresBy } from '../featureParity.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ENTRY = fileURLToPath(new URL('../main.jsx', import.meta.url));
let seam;
const phone = async () => {
  if (!seam) {
    const { modules } = await analyzeSeam(ENTRY);
    // Data tables (src/data/) name labels they never draw, such as every safety alert's title.
    seam = { modules: new Set(modules), source: renderingSource(modules.filter((m) => !m.startsWith('src/data/'))) };
  }
  return seam;
};

const listed = () => execSync(
  "find src/components src/features -name '*.jsx' -not -path '*__tests__*'",
  { cwd: ROOT },
).toString().trim().split('\n').filter(Boolean);

describe('desktop feature parity', () => {
  it('every desktop component file has a phone decision', () => {
    const { undecided, unknown } = coverageGaps(desktopFiles(listed()), FEATURES);
    expect(undecided).toEqual([]);
    expect(unknown).toEqual([]);
  });

  it('the coverage guard catches a new desktop file and a stale entry', () => {
    const { undecided, unknown } = coverageGaps(
      [...desktopFiles(listed()), 'src/components/BrandNewPanel.jsx'],
      { ...FEATURES, ghost: { status: 'skip', why: 'x', desktop: ['src/components/Gone.jsx'] } },
    );
    expect(undecided).toEqual(['src/components/BrandNewPanel.jsx']);
    expect(unknown).toEqual(['src/components/Gone.jsx']);
  });

  it('settings and shared ui primitives are left to their own guards', () => {
    expect(desktopFiles([
      'src/components/settings/AppearanceSettings.jsx',
      'src/components/ui/Button.jsx',
      'src/components/Sidebar.jsx',
    ])).toEqual(['src/components/Sidebar.jsx']);
  });

  it('every feature has a known status, a title, and a reason when it is not on the phone', () => {
    for (const [id, f] of Object.entries(FEATURES)) {
      expect(STATUSES, id).toContain(f.status);
      expect(f.title, id).toMatch(/\S/);
      expect(f.desktop.length, id).toBeGreaterThan(0);
      if (f.status !== 'on') expect(f.why, id).toMatch(/\S/);
      if (f.status === 'todo') expect(f.label, id).toMatch(/\S/);
      if (f.status === 'on') expect((f.shippingPhone || f.phone)?.length, id).toBeGreaterThan(0);
    }
  });

  it('checks dedicated phone components in the app entry that renders them', async () => {
    const { modules } = await phone();
    const app = fileURLToPath(new URL('../../preview/phone.js', import.meta.url));
    const production = new Set((await analyzeSeam(app)).modules);
    const missing = featuresBy('on').flatMap(([id, f]) => [
      ...(f.phone || []).filter(m => !modules.has(m)).map(m => `${id} (probe): ${m}`),
      ...(f.shippingPhone || []).filter(m => !production.has(m)).map(m => `${id} (shipping): ${m}`),
    ]);
    expect(missing).toEqual([]);
  });

  it('lists the backlog and the features waiting for Rokas', () => {
    const line = (status) => featuresBy(status).map(([id]) => id).join(', ');
    console.info(`[feature parity] todo: ${line('todo')}\n[feature parity] skip (to approve): ${line('skip')}`);
    expect(featuresBy('on').length).toBeGreaterThan(20);
  });
});

// One expected failure per feature still to build: the phone does not render its label yet.
describe('desktop features still to bring to the phone', () => {
  const todo = featuresBy('todo');
  // An empty backlog is a suite with no tests, which Vitest counts as a failure.
  if (!todo.length) it('has nothing left to bring', () => expect(todo).toEqual([]));
  for (const [id, f] of todo) {
    it.fails(`${id}: ${f.title} (renders ${f.label})`, async () => {
      const { source } = await phone();
      expect(names(source, f.label)).toBe(true);
    });
  }
});
