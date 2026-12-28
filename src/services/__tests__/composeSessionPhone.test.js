// @vitest-environment jsdom
// The phone's engine keeps a picture of the text in a file, so the saved compose names the file.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => new Map());
vi.mock('../../stores/safeStorage', async original => ({ ...await original(), safeStorage: {
  getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) } }));
const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('../../mobile/transport', () => ({ daemonCall: rpc, listen: vi.fn(), pickFiles: vi.fn(), openFile: vi.fn(), shareFile: vi.fn() }));

import { forgetPictures, keepPictureFile, restorePictures, shortenPictures } from '../../utils/heavyData';
import { loadComposeSession, saveComposeSession } from '../composeSession';

beforeEach(() => { vi.stubEnv('ARIA_PHONE', 'true'); stored.clear(); forgetPictures(); rpc.mockReset(); });
afterEach(() => vi.unstubAllEnvs());

it('saves a picture as its file and reads it back after a restart', async () => {
  const content = 'Y2F0'.repeat(60000);
  const uri = `data:image/png;base64,${content}`;
  const body = shortenPictures(`<p>Look</p><img src="${uri}">`);
  const name = /src="([^"]+)"/.exec(body)[1];
  const file = { handle: 'out/1/cat.png', name: 'cat.png', size: 3, mime: 'image/png', cid: 'x@mailvault.inline' };
  keepPictureFile(name, file);
  saveComposeSession([{ id: 1, initialData: { body, to: 'a@x.test' } }]);
  expect([...stored.values()].join('')).toContain('out/1/cat.png');
  expect([...stored.values()].join('')).not.toContain(content);

  forgetPictures();
  rpc.mockResolvedValue({ content });
  const [window] = await loadComposeSession();
  expect(rpc).toHaveBeenCalledWith('mobile.compose.picture', { handle: 'out/1/cat.png' });
  expect(restorePictures(window.initialData.body)).toContain(uri);
});
