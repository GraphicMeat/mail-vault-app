// The daemon call behind "Recognize text in previews": a failed call is not the platform's
// "cannot" (the viewer asks again later); only the daemon's own `supported: false` is.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../transport', () => ({ send: (...a) => send(...a) }));
const { recognizeLines, textRecognitionAvailable } = await import('../previewOcr');

beforeEach(() => send.mockReset());

describe('recognizeLines', () => {
  it('passes the image and its type to the daemon and keeps the lines', async () => {
    send.mockResolvedValue({ supported: true, reason: null, lines: [{ text: 'Hi', x: 0, y: 0, w: 1, h: 1 }, null] });
    const result = await recognizeLines('QUJD', 'image/png');
    expect(send).toHaveBeenCalledWith('ocr_recognize_lines', { image: 'QUJD', mime: 'image/png' });
    expect(result).toEqual({ supported: true, reason: null, lines: [{ text: 'Hi', x: 0, y: 0, w: 1, h: 1 }] });
  });

  it("keeps the daemon's own unsupported answer", async () => {
    send.mockResolvedValue({ supported: false, reason: 'no-language', lines: [] });
    expect(await recognizeLines('QUJD', 'image/png')).toEqual({ supported: false, reason: 'no-language', lines: [] });
  });

  it('answers a failed call as failed, not unsupported', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    send.mockRejectedValue(new Error('unknown method: ocr_recognize_lines'));
    expect((await recognizeLines('QUJD', 'image/png')).reason).toBe('failed');
    send.mockResolvedValue(undefined);
    expect((await recognizeLines('QUJD', 'image/png')).reason).toBe('failed');
    warn.mockRestore();
  });
});

describe('textRecognitionAvailable', () => {
  it('is macOS and Windows only', () => {
    expect(textRecognitionAvailable('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe(true);
    expect(textRecognitionAvailable('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe(true);
    expect(textRecognitionAvailable('Mozilla/5.0 (X11; Linux x86_64)')).toBe(false);
  });
});
