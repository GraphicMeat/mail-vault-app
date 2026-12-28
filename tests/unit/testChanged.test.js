// scripts/test-changed.mjs picks tests by the import graph; a change to the test setup itself is
// in no graph, so it must run everything.
import { describe, it, expect } from 'vitest';
import { crates, journeys, mode } from '../../scripts/test-changed.mjs';

describe('test-changed mode', () => {
  it('runs everything when the test setup changed', () => {
    for (const file of ['package.json', 'package-lock.json', 'vitest.config.js', 'vitest.setup.js']) {
      expect(mode(['src/App.jsx', file])).toBe('all');
    }
  });

  it('runs related tests for source, style and nested config changes', () => {
    expect(mode(['src/App.jsx', 'src/styles/fold.css', 'website/package.json', 'vite.demo.config.js'])).toBe('related');
  });
});

describe('test-changed crates', () => {
  const packages = [
    { name: 'core', dir: 'src-core', deps: ['proto'] },
    { name: 'daemon', dir: 'src-daemon', deps: ['core'] },
    { name: 'shell', dir: 'src-tauri', deps: ['core'] },
    { name: 'proto', dir: 'vendor/proto', deps: [] },
    { name: 'mobile', dir: 'src-tauri-mobile', deps: [] },
    { name: 'native', dir: 'src-tauri-mobile/native', deps: [] },
  ];
  const tested = new Set(['core', 'daemon', 'proto', 'native']);

  it('a crate and everything that depends on it, kept to the tested ones', () => {
    expect(crates(['src-daemon/methods.json'], packages, tested)).toEqual(['daemon']);
    expect(crates(['src-core/src/lib.rs'], packages, tested)).toEqual(['core', 'daemon']);
    expect(crates(['vendor/proto/src/lib.rs'], packages, tested)).toEqual(['core', 'daemon', 'proto']);
  });

  it('a nested crate owns its files, not the crate around it', () => {
    expect(crates(['src-tauri-mobile/native/src/lib.rs'], packages, tested)).toEqual(['native']);
  });

  it('no crate for frontend files, every tested crate for the workspace manifest', () => {
    expect(crates(['src/App.jsx', 'src-corefoo/x.rs'], packages, tested)).toEqual([]);
    expect(crates(['Cargo.lock'], packages, tested)).toEqual(['core', 'daemon', 'native', 'proto']);
  });
});

describe('test-changed journeys', () => {
  const cases = [
    { filename: 'a.json', covers: { 'src/ui/A.jsx': '1-x' } },
    { filename: 'b.json', covers: { 'src/ui/B.jsx': '1-y', 'setting/z': 'z' } },
  ];

  it('those that cover a changed file, and the changed ones', () => {
    expect(journeys(['src/ui/A.jsx'], cases)).toEqual(['a.json']);
    expect(journeys(['tests/ui/cases/b.json'], cases)).toEqual(['b.json']);
  });

  it('all of them for a stylesheet or the preview shell, which reach every screen', () => {
    expect(journeys(['src/styles/app-main.css'], cases)).toEqual(['a.json', 'b.json']);
    expect(journeys(['src/demo/deviceKeyboard.js'], cases)).toEqual(['a.json', 'b.json']);
    expect(journeys(['website/styles.css'], cases)).toBeNull();
  });

  it('none but the check for other app files, and nothing at all outside the UI', () => {
    expect(journeys(['src/ui/C.jsx'], cases)).toEqual([]);
    expect(journeys(['src-core/src/lib.rs', 'src/ui/__tests__/A.test.jsx', 'website/index.html'], cases)).toBeNull();
  });
});
