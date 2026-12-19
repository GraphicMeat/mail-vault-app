// scripts/test-changed.mjs picks tests by the import graph; a change to the test setup itself is
// in no graph, so it must run everything.
import { describe, it, expect } from 'vitest';
import { crates, mode } from '../../scripts/test-changed.mjs';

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
