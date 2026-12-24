// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.mock('../../service', () => ({ fontsRender: vi.fn().mockResolvedValue({ registered: [] }) }));
vi.mock('../../../../services/daemonClient', () => ({ daemonCall: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

const parse = (b) => new DOMParser().parseFromString(`<body>${b}</body>`, 'text/html');
const LIST = { fonts: [{ family: 'Lora' }], downloading: [] };

let fontsRender, daemonCall, prepareMailFonts;
const called = () => daemonCall.mock.calls.map(([method]) => method);
beforeEach(async () => {
  vi.resetModules();
  ({ fontsRender } = await import('../../service'));
  ({ daemonCall } = await import('../../../../services/daemonClient'));
  ({ prepareMailFonts } = await import('../mailFonts'));
  fontsRender.mockReset().mockResolvedValue({ registered: [] });
  daemonCall.mockReset().mockResolvedValue(LIST);
});

describe('Blitz mail fonts', () => {
  it('sends the installed families a mail names, and downloads none of the others', async () => {
    await prepareMailFonts(parse('<p style="font-family: Lora, serif">a</p><p style="font-family:\'Merriweather\'">b</p><p style="font-family: Arial">c</p>'));
    expect(fontsRender.mock.calls).toEqual([[['Lora']]]);
    await new Promise(r => setTimeout(r, 20));
    expect(called()).toEqual(['fonts.list']);
  });

  it('asks the daemon for its list once, not on every mail that names a font it lacks', async () => {
    for (let i = 0; i < 3; i++) await prepareMailFonts(parse('<p style="font-family: Merriweather">b</p>'));
    expect(called()).toEqual(['fonts.list']);
    expect(fontsRender).not.toHaveBeenCalled();
  });

  it('never throws and never waits more than 300 ms', async () => {
    fontsRender.mockImplementationOnce(() => new Promise(() => {}));
    const t0 = Date.now();
    await prepareMailFonts(parse('<p style="font-family: Lora">a</p>'));
    expect(Date.now() - t0).toBeLessThan(1000);
    fontsRender.mockRejectedValueOnce(new Error('worker gone'));
    await prepareMailFonts(parse('<p style="font-family: Lora">a</p>'));
    await prepareMailFonts(undefined);
  });

  it('a hanging fonts.list does not hold it past the cap, and installed families still go out when it answers', async () => {
    vi.useFakeTimers();
    try {
      let answer;
      daemonCall.mockImplementationOnce(() => new Promise(r => { answer = r; }));
      let done = false;
      void prepareMailFonts(parse('<p style="font-family: Lora">a</p>')).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(299);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(done).toBe(true);
      expect(fontsRender).not.toHaveBeenCalled();
      // The list arrives late: what is installed is registered then, so the worker rebuilds the doc.
      answer(LIST);
      await vi.advanceTimersByTimeAsync(0);
      expect(fontsRender).toHaveBeenCalledWith(['Lora']);
    } finally {
      vi.useRealTimers();
    }
  });
});
