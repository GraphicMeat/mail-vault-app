// @vitest-environment node
// On the phone the engine keeps the mail: there is no Maildir to create, so reading or saving
// accounts never waits on an app data dir or a filesystem plugin the phone shell does not have.
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sent: [] }));
vi.mock('../../transport.js', () => ({
  send: vi.fn(async (cmd) => { h.sent.push(cmd); throw new Error('Unavailable on mobile: ' + cmd); }),
}));
vi.mock('../../../i18n/index.js', () => ({ t: (k) => k }));
const fs = vi.hoisted(() => ({ exists: vi.fn(async () => { throw new Error('plugin fs not found'); }), mkdir: vi.fn(async () => { throw new Error('plugin fs not found'); }) }));
vi.mock('@tauri-apps/plugin-fs', () => fs);
globalThis.window = { __TAURI__: { event: { listen: () => Promise.resolve(() => {}) } } };
afterEach(() => vi.unstubAllEnvs());

it('initBasic on the phone touches no app data dir and no filesystem', async () => {
  vi.stubEnv('ARIA_PHONE', 'true');
  const { initBasic } = await import('../accounts.js');
  await expect(initBasic()).resolves.toBeUndefined();
  expect(fs.exists).not.toHaveBeenCalled();
  expect(fs.mkdir).not.toHaveBeenCalled();
});
