// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import encodeQR from 'qr';
import decodeQR from 'qr/decode.js';
import { createWebcam } from '../webcamQr';

afterEach(() => vi.restoreAllMocks());

const camera = () => {
  const track = { stop: vi.fn() };
  return { track, stream: { getTracks: () => [track] } };
};
const video = () => ({ srcObject: null, videoWidth: 1280, videoHeight: 720, play: async () => {} });
const canvas = () => vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {}, getImageData: (_x, _y, width, height) => ({ width, height, data: [] }) });

it('reads until a picture holds a code, and turns the camera off when closed', async () => {
  canvas();
  const { stream, track } = camera();
  const read = vi.fn().mockResolvedValueOnce(null).mockResolvedValue('MVQS1:code');
  const cam = createWebcam({ media: { getUserMedia: async () => stream }, read });
  const element = video();
  expect(await cam.access(element)).toBe('granted');
  expect(element.srcObject).toBe(stream);
  expect(await cam.scan()).toBe('MVQS1:code');
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ width: 720, height: 720 }));
  await cam.cancel();
  expect(track.stop).toHaveBeenCalled();
  expect(element.srcObject).toBeNull();
  await expect(cam.scan()).rejects.toMatchObject({ code: 'CANCELLED' });
});

it('tells no camera from a refused one', async () => {
  const failing = name => ({ getUserMedia: async () => { throw Object.assign(new Error(name), { name }); } });
  expect(await createWebcam({ media: undefined }).access(video())).toBe('none');
  expect(await createWebcam({ media: failing('NotFoundError') }).access(video())).toBe('none');
  expect(await createWebcam({ media: failing('NotAllowedError') }).access(video())).toBe('denied');
  await expect(createWebcam({ media: failing('AbortError') }).access(video())).rejects.toThrow();
});

it('turns off a camera that opens after the scan was closed', async () => {
  const { stream, track } = camera();
  let open;
  const cam = createWebcam({ media: { getUserMedia: () => new Promise(resolve => { open = () => resolve(stream); }) } });
  const access = cam.access(video());
  await cam.cancel();
  open();
  expect(await access).toBe('failed');
  expect(track.stop).toHaveBeenCalled();
});

it('the decoder reads a code as long as the longest part', () => {
  const text = `MVQS1:deadbeef:10/20:${'aB3_-'.repeat(155)}`;
  const modules = encodeQR(text, 'raw', { ecc: 'medium', border: 4 });
  const scale = 4;
  const side = modules.length * scale;
  const data = new Uint8Array(side * side * 4).fill(255);
  for (let y = 0; y < side; y += 1) for (let x = 0; x < side; x += 1) {
    if (modules[Math.floor(y / scale)][Math.floor(x / scale)]) data.fill(0, (y * side + x) * 4, (y * side + x) * 4 + 3);
  }
  expect(decodeQR({ width: side, height: side, data })).toBe(text);
});
