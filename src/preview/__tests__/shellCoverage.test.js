import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import daemon from '../../../src-daemon/methods.json';
import engine from '../../../src-mobile-engine/methods.json';
import { SHELL, SHELL_DESKTOP_ONLY, SHELL_MISSING } from '../shell';
import { PHONE } from '../transport';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn(), DaemonError: Error, shareFile: vi.fn() }));

// Every shell command the desktop UI invokes has a decided phone path: answered on the phone
// (SHELL: a phone shell command, an engine method, or the entry itself), none by design
// (SHELL_DESKTOP_ONLY) or not yet (SHELL_MISSING). Daemon methods are bridgeCoverage.test.js's.
const root = path.resolve(__dirname, '../../..');
// Desktop's own `invoke`, the transport's `send` and the wrappers around them (DefaultMailApp's
// `ask`, DaemonAlwaysOn's `sync`), with a literal name.
const CALL = /\b(invoke|inv|tauriInvoke|invokeSend|invokeCountSurface|transportSend|send|withPath|ask|sync)\??\.?\(\s*['"`]([A-Za-z0-9_:|-]+)['"`]/g;
// The phone's own code, the demo, tests; slashMenuExtension's `send` is the editor's, not the transport's.
const SKIP_DIR = /^(mobile|preview|demo|test|__tests__)$/;
const SKIP_FILE = /\.test\.|slashMenuExtension\.js$/;

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIR.test(entry.name) ? [] : sources(at);
    return /\.(jsx?|mjs)$/.test(entry.name) && !SKIP_FILE.test(entry.name) ? [at] : [];
  });
}
const daemonNames = new Set(daemon.map(r => r.name));
const invoked = new Set();
for (const file of sources(path.join(root, 'src'))) {
  for (const m of fs.readFileSync(file, 'utf8').matchAll(CALL)) invoked.add(m[2]);
}
const names = [...invoked].filter(n => !daemonNames.has(n)).sort();
const lib = fs.readFileSync(path.join(root, 'src-tauri-mobile/src/lib.rs'), 'utf8');
const handlers = lib.match(/generate_handler!\[([\s\S]*?)\]/)[1].split(',').map(s => s.trim().split('::').pop()).filter(Boolean);
const places = n => Number(Object.hasOwn(SHELL, n)) + Number(SHELL_DESKTOP_ONLY.some(re => re.test(n))) + Number(SHELL_MISSING.includes(n));

describe('the phone answers every desktop shell command', () => {
  it('places every invoked shell command exactly once', () => {
    expect(names.length).toBeGreaterThan(50);
    expect(names.filter(n => places(n) !== 1)).toEqual([]);
  });

  it('maps only invoked commands, each to a phone shell command or an engine method', () => {
    expect(Object.keys(SHELL).filter(n => !names.includes(n))).toEqual([]);
    const targets = Object.values(SHELL).filter(e => typeof e !== 'function').map(e => e.to);
    expect(targets.filter(t => !handlers.includes(t) && !engine.includes(t))).toEqual([]);
    expect(Object.keys(SHELL).length).toBeGreaterThan(0);
  });

  it('has the command the bridge opens links with', () => {
    expect(handlers).toContain('mobile_open_url');
  });

  it('lists each missing command once, as an invoked command with no other path', () => {
    expect(new Set(SHELL_MISSING).size).toBe(SHELL_MISSING.length);
    expect(SHELL_MISSING.filter(n => !names.includes(n))).toEqual([]);
    expect(names.filter(n => Object.hasOwn(PHONE, n))).toEqual([]);
  });
});
