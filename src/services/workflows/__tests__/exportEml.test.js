// @vitest-environment jsdom
// Export .eml: the archived message's own bytes, as they came, on desktop and phone.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../../transport', async original => ({ ...(await original()), send }));
const phone = vi.hoisted(() => ({ daemonCall: vi.fn(), shareFile: vi.fn(async () => {}), openFile: vi.fn(async () => {}), DaemonError: Error }));
vi.mock('../../../mobile/transport', () => phone);
const dialog = vi.hoisted(() => ({ save: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => dialog);
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: async () => true, mkdir: vi.fn() }));
vi.mock('@tauri-apps/api/path', () => ({ join: async (...parts) => parts.join('/') }));

const { exportEml } = await import('../exportEml');

const mail = (uid, extra = {}) => ({
  uid, _accountId: 'a1', _mailbox: 'INBOX', isArchived: true, subject: 'Invoice 7/8', date: '2026-08-01T10:00:00Z',
  from: { name: 'Ann', address: 'ann@example.test' }, ...extra,
});
const state = { accounts: [{ id: 'a1' }], activeAccountId: 'a1', activeMailbox: 'INBOX', archivedEmailIds: new Set() };
const invoke = vi.fn();
beforeEach(() => {
  send.mockReset().mockImplementation(async (_m, { uid } = {}) => `RAW${uid}`);
  invoke.mockReset();
  dialog.save.mockReset().mockResolvedValue('/out/picked.eml');
  dialog.open.mockReset().mockResolvedValue('/out');
  window.__TAURI__ = { core: { invoke } };
});
afterEach(() => { vi.unstubAllEnvs(); delete window.__TAURI__; });

it('saves one message where the person picks', async () => {
  await exportEml([mail(1)], state);
  expect(dialog.save.mock.calls[0][0].defaultPath).toMatch(/^2026-08-01 \d{4} - Ann - Invoice 7 8\.eml$/);
  expect(send).toHaveBeenCalledWith('maildir_read_raw_source', { accountId: 'a1', mailbox: 'INBOX', uid: 1 });
  expect(invoke.mock.calls).toEqual([['save_attachment_to', expect.objectContaining({ contentBase64: 'RAW1', destPath: '/out/picked.eml' })]]);
});

it('saves several into one folder under their own names, only the archived ones', async () => {
  await exportEml([mail(1), mail(2), mail(3, { isArchived: false })], state);
  const paths = invoke.mock.calls.map(c => c[1].destPath);
  expect(paths).toHaveLength(2);
  expect(new Set(paths).size).toBe(2);
  expect(paths.every(p => p.startsWith('/out/') && p.endsWith('.eml'))).toBe(true);
});

it('says so when a message has no bytes to export', async () => {
  send.mockResolvedValue(null);
  await expect(exportEml([mail(1)], state)).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
});

it('goes to the share sheet on the phone', async () => {
  vi.stubEnv('ARIA_PHONE', 'true');
  phone.daemonCall.mockImplementation(async (_m, p) => ({ path: '/cache/att/x', name: p.name, mime: p.mime }));
  await exportEml([mail(1)], state);
  expect(phone.daemonCall).toHaveBeenCalledWith('mobile.export.file', { name: expect.stringMatching(/\.eml$/), mime: 'message/rfc822', base64: 'RAW1' });
  expect(phone.shareFile).toHaveBeenCalledTimes(1);
  expect(dialog.save).not.toHaveBeenCalled();
});
