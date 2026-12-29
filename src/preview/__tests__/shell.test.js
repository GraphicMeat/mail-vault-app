import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { daemonCall as rpc, shareFile } from '../../mobile/transport';
import { invoke as coreInvoke } from '@tauri-apps/api/core';
import { invoke, shellCall, wrapGlobal } from '../shell';
import { send } from '../transport';
import { exportContacts } from '../../services/contactsExport';

const bus = vi.hoisted(() => new Map());
vi.mock('../../mobile/transport', () => ({
  daemonCall: vi.fn(),
  shareFile: vi.fn(async () => {}),
  DaemonError: class extends Error { constructor(message, code) { super(message); this.code = code; } },
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name, handler) => { bus.set(name, handler); return () => bus.delete(name); }),
  emit: vi.fn(async (name, payload) => { bus.get(name)?.({ payload }); }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => 'native') }));
// iOS has no Downloads directory: the picker's default path must not stop the export.
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn(async () => { throw new Error('unknown path'); }),
  join: async (...parts) => parts.join('/'),
}));

// The desktop UI's shell commands on the phone: each answered by the phone shell or the engine,
// whichever way desktop code reaches the shell (the transport's send, the live global bridge, or
// the `@tauri-apps/api/core` module the phone build points at preview/shell.js).
const native = vi.fn(async () => 'native');
beforeEach(() => { rpc.mockReset(); shareFile.mockClear(); native.mockClear(); coreInvoke.mockClear(); bus.clear(); });
afterEach(() => vi.unstubAllGlobals());
const args = mock => mock.mock.calls.map(call => call.slice(0, 2));

it('Settings > Logs reads and clears the engine log', async () => {
  rpc.mockResolvedValueOnce({ text: 'L', bytes: 1 }).mockResolvedValueOnce({});
  expect(await shellCall('read_logs', { lines: 500 }, native)).toBe('L');
  expect(await shellCall('clear_logs', undefined, native)).toBe(null);
  expect(rpc.mock.calls).toEqual([['mobile.logs.get', { lines: 500 }], ['mobile.logs.clear', {}]]);
  expect(native).not.toHaveBeenCalled();
});

it('Settings > Data Usage reads the engine\'s counts, and none for an account it does not measure', async () => {
  const entry = { accountId: 'a', measured: true, today: { down: 1, up: 2 }, week: { down: 3, up: 4 }, month: { down: 5, up: 6 }, year: { down: 7, up: 8 }, limits: {}, typed: {}, paused: true };
  rpc.mockResolvedValue({ accounts: [entry, { ...entry, accountId: 'b', measured: false, paused: false }] });
  const { today, week, month, year } = entry;
  expect(await shellCall('get_transfer_stats', {}, native)).toEqual({ accounts: { a: { today, week, month, year, measured: true, paused: true }, b: { today, week, month, year, measured: false, paused: false } } });
  expect(rpc).toHaveBeenCalledWith('mobile.dataUsage.get', {});
  expect(native).not.toHaveBeenCalled();
});

it('a log line and the app icon go to the phone shell', async () => {
  await shellCall('log_from_frontend', { message: 'm' }, native);
  await shellCall('set_app_icon', { icon: 'teal' }, native);
  expect(args(native)).toEqual([['mobile_log', { line: 'm' }], ['mobile_app_icon', { icon: 'teal' }]]);
});

it('uses the native settings panel and takes mailto links from the mobile queue', async () => {
  native.mockResolvedValueOnce(null).mockResolvedValueOnce(['mailto:a@example.test']);
  await shellCall('mobile_default_mail_settings', {}, native);
  expect(await shellCall('take_pending_mailto', undefined, native)).toEqual(['mailto:a@example.test']);
  expect(args(native)).toEqual([['mobile_default_mail_settings', {}], ['mobile_mailto_take', {}]]);
  expect(rpc).not.toHaveBeenCalled();
});

it('takes sign-in links from the mobile queue', async () => {
  native.mockResolvedValueOnce(['mailvault://activate?token=x']);
  expect(await shellCall('take_pending_activation', undefined, native)).toEqual(['mailvault://activate?token=x']);
  expect(args(native)).toEqual([['mobile_activation_take', {}]]);
});

it('connectivity is the web view\'s own', async () => {
  vi.stubGlobal('navigator', { onLine: false });
  expect(await shellCall('check_network_connectivity', {}, native)).toBe(false);
  expect(native).not.toHaveBeenCalled();
});

it('the folder picker answers the share sheet; a file picker is unsupported', async () => {
  const folder = await shellCall('plugin:dialog|open', { options: { directory: true, multiple: false } }, native);
  expect(typeof folder === 'string' && folder.length > 0).toBe(true);
  await expect(shellCall('plugin:dialog|open', { options: { multiple: false } }, native)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(native).not.toHaveBeenCalled();
});

it('commands the registry does not answer reach the shell unchanged', async () => {
  expect(await shellCall('daemon_rpc', { method: 'mobile.ping' }, native)).toBe('native');
  expect(args(native)).toEqual([['daemon_rpc', { method: 'mobile.ping' }]]);
});

it('the live global bridge answers through the registry and keeps the rest of core', async () => {
  const w = { __TAURI__: { core: Object.freeze({ invoke: native, Channel: 1 }) } };
  wrapGlobal(w);
  await w.__TAURI__.core.invoke('set_app_icon', { icon: 'red' });
  await w.__TAURI__.core.invoke('mobile_ping', {});
  expect(args(native)).toEqual([['mobile_app_icon', { icon: 'red' }], ['mobile_ping', {}]]);
  expect(w.__TAURI__.core.Channel).toBe(1);
});

it('the core module and the transport send answer through the registry too', async () => {
  await invoke('set_app_icon', { icon: 'sand' });
  expect(args(coreInvoke)).toEqual([['mobile_app_icon', { icon: 'sand' }]]);
  rpc.mockResolvedValueOnce({ text: 'T', bytes: 1 });
  expect(await send('read_logs', { lines: 5 })).toBe('T');
  expect(rpc).toHaveBeenCalledWith('mobile.logs.get', { lines: 5 });
});

it('Contacts > Export hands the engine\'s vCard file to the share sheet', async () => {
  vi.stubGlobal('window', { __TAURI__: { core: { invoke: native } } });
  wrapGlobal(window);
  rpc.mockResolvedValueOnce({ path: '/cache/att/h', name: 'contacts.vcf', mime: 'text/vcard', count: 2 });
  expect(await exportContacts('Export')).toEqual({ ok: true });
  expect(rpc.mock.calls).toEqual([['mobile.people.exportVcf', {}]]);
  expect(shareFile).toHaveBeenCalledWith({ path: '/cache/att/h', name: 'contacts.vcf', mime: 'text/vcard' });
  expect(native).not.toHaveBeenCalled();
});

it('opens a link through the phone shell, and says when it was refused', async () => {
  const { open } = await import('../shell');
  await open('https://example.com/a');
  expect(args(coreInvoke)).toEqual([['mobile_open_url', { url: 'https://example.com/a' }]]);
  coreInvoke.mockRejectedValueOnce(new Error('INVALID'));
  await expect(open('file:///etc/passwd')).rejects.toThrow('INVALID');
});
