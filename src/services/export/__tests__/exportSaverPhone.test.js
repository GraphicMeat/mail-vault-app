// The phone has no save panel and no Finder: an exported file goes to the share sheet (Save) or
// the system viewer (Open) through the engine's export file (mobile.export.file, which takes the
// PNG and HTML desktop exports), an attachment beside it after it.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const phone = vi.hoisted(() => ({ daemonCall: vi.fn(), shareFile: vi.fn(async () => {}), openFile: vi.fn(async () => {}), DaemonError: Error }));
vi.mock('../../../mobile/transport', () => phone);
const dialog = vi.hoisted(() => ({ save: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => dialog);

const { saveOneFile, saveFilesToDirectory, openInDefaultApp } = await import('../exportSaver');

const png = { name: 'shot.png', base64: 'AAAA' };
const html = { name: 'mail.html', base64: 'PGgxPg==' };
const written = name => ({ path: `/cache/att/${name}`, name, mime: name.endsWith('.png') ? 'image/png' : 'text/html' });
const invoke = vi.fn();

beforeEach(() => {
  vi.stubEnv('ARIA_PHONE', 'true');
  phone.daemonCall.mockReset().mockImplementation(async (_m, p) => written(p.name));
  phone.shareFile.mockClear();
  phone.openFile.mockClear();
  globalThis.window = { __TAURI__: { core: { invoke } } };
});
afterEach(() => vi.unstubAllEnvs());

it('Save shares the file, then the attachments beside it, named after it', async () => {
  const out = await saveOneFile(png, 'Export', [{ name: 'invoice.pdf', base64: 'JVBE' }]);
  expect(phone.daemonCall.mock.calls).toEqual([['mobile.export.file', { name: 'shot.png', mime: 'image/png', base64: 'AAAA' }],
    ['mobile.export.file', { name: 'shot - invoice.pdf', mime: 'application/octet-stream', base64: 'JVBE' }]]);
  expect(phone.shareFile).toHaveBeenCalledWith(written('shot.png'));
  expect(phone.shareFile).toHaveBeenCalledTimes(2);
  expect(out).toEqual({ path: 'shot.png', failed: [] });
  expect(dialog.save).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});

it('several files are shared one by one; what cannot go is reported', async () => {
  phone.daemonCall.mockImplementation(async (_m, p) => { if (p.name === 'a.pdf') throw new Error('no space'); return written(p.name); });
  const out = await saveFilesToDirectory([png, html, { name: 'a.pdf', base64: 'JVBE' }], 'Export');
  expect(phone.daemonCall.mock.calls.map(c => c[1].name)).toEqual(['shot.png', 'mail.html', 'a.pdf']);
  expect(phone.shareFile).toHaveBeenCalledTimes(2);
  expect(out).toMatchObject({ written: 2, failed: ['a.pdf'] });
  expect(dialog.open).not.toHaveBeenCalled();
});

it('Open hands the file to the system viewer', async () => {
  await openInDefaultApp(html);
  expect(phone.daemonCall).toHaveBeenCalledWith('mobile.export.file', { name: 'mail.html', mime: 'text/html', base64: 'PGgxPg==' });
  expect(phone.openFile).toHaveBeenCalledWith(written('mail.html'));
  expect(invoke).not.toHaveBeenCalled();
});
