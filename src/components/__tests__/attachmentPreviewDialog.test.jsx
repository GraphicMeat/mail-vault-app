// @vitest-environment jsdom
//
// The preview dialog around the viewer: it fills the window, always offers
// "Open in default app" next to Download in the app, and asks the daemon to
// recognize text only while Settings > Behavior > "Recognize text in previews"
// is on (`ocr_recognize_lines`; an old daemon without the method is the same
// as a platform without OCR: the picture, no text, no error).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';

vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))),
    has: () => true,
  });
});
// One component per tag, as framer-motion's own `motion.div` is: a fresh type
// per access would remount the dialog's content (the viewer) on every render.
vi.mock('framer-motion', () => {
  const MotionDiv = React.forwardRef(({ children, initial, animate, exit, transition, ...props }, ref) =>
    React.createElement('div', { ...props, ref }, children));
  return {
    motion: new Proxy({}, { get: () => MotionDiv }),
    AnimatePresence: ({ children }) => children,
  };
});
vi.mock('../../services/pdfjs', () => ({ openPdfDocument: vi.fn() }));

const { send, settings } = vi.hoisted(() => ({
  send: vi.fn(),
  settings: { previewTextRecognition: false, setPreviewTextRecognition: null },
}));
vi.mock('../../services/transport', () => ({ send: (...a) => send(...a) }));
vi.mock('../../stores/settingsStore', () => {
  const hook = (selector) => selector(settings);
  hook.getState = () => settings;
  return { useSettingsStore: hook };
});

const { AttachmentPreviewDialog } = await import('../email/AttachmentPreviewDialog');

const PNG_B64 = 'iVBORw0KGgo=';
const PNG = { filename: 'photo.png', contentType: 'image/png', size: 900 };
const LINES = [{ text: 'Total 42', x: 0.2, y: 0.3, w: 0.3, h: 0.04 }];
const loadContent = () => Promise.resolve(PNG_B64);

const ocrCalls = () => send.mock.calls.filter(([cmd]) => cmd === 'ocr_recognize_lines');
// jsdom decodes and draws nothing: a sized <img> that "loaded", a canvas whose PNG is 'scan'.
const SCAN_B64 = btoa('scan');
async function loadImage() {
  const img = await screen.findByTestId('attachment-preview-image');
  Object.defineProperty(img, 'naturalWidth', { value: 640, configurable: true });
  Object.defineProperty(img, 'naturalHeight', { value: 480, configurable: true });
  fireEvent.load(img);
  return img;
}

const realUA = navigator.userAgent;
const setUA = (ua) => Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });

beforeEach(() => {
  setUA('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15');
  window.__TAURI__ = { core: { invoke: vi.fn() } };
  settings.previewTextRecognition = false;
  settings.setPreviewTextRecognition = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage() {} });
  HTMLCanvasElement.prototype.toBlob = (cb) => cb(new Blob(['scan'], { type: 'image/png' }));
  send.mockReset();
  send.mockImplementation(async (cmd) => {
    if (cmd === 'ocr_recognize_lines') return { supported: true, reason: null, lines: LINES };
    throw new Error(`unexpected ${cmd}`);
  });
});
afterEach(() => { cleanup(); delete window.__TAURI__; setUA(realUA); });

function renderDialog(props = {}) {
  return render(<AttachmentPreviewDialog attachment={PNG} kind="image" loadContent={loadContent}
    onDownload={vi.fn()} onSaveAs={vi.fn()} onOpen={vi.fn()} onClose={vi.fn()} {...props} />);
}

describe('AttachmentPreviewDialog', () => {
  it('fills the window', async () => {
    renderDialog();
    const dialog = await screen.findByTestId('attachment-preview-dialog');
    expect(dialog.className).toContain('h-full');
    expect(dialog.className).not.toContain('max-w-2xl');
  });

  it('always offers Open in default app beside Download', async () => {
    const onOpen = vi.fn();
    renderDialog({ onOpen });
    await screen.findByTestId('attachment-preview-image');
    expect(screen.getByTestId('attachment-preview-download')).toBeTruthy();
    fireEvent.click(screen.getByTestId('attachment-preview-open'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('keeps both after a download', async () => {
    renderDialog({ downloadedPath: '/Users/test/Downloads/photo.png' });
    await screen.findByTestId('attachment-preview-image');
    expect(screen.getByTestId('attachment-preview-open')).toBeTruthy();
    expect(screen.getByTestId('attachment-preview-download')).toBeTruthy();
  });

  // A server-only message downloads first, which a slow provider stretches to half a minute.
  it('says it is downloading until the bytes arrive', async () => {
    let arrive;
    renderDialog({ loadContent: () => new Promise((resolve) => { arrive = resolve; }) });
    expect((await screen.findByRole('status')).textContent).toBe('Downloading…');
    await act(async () => arrive(PNG_B64));
    await screen.findByTestId('attachment-preview-image');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says a file without bytes cannot be shown instead of spinning forever', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderDialog({ attachment: { filename: 'lease.pdf', contentType: 'application/pdf', size: 0 }, kind: 'pdf', loadContent: async () => '' });
    expect((await screen.findByTestId('attachment-viewer-error')).textContent).toBe("Couldn't load a preview");
  });

  it('offers neither for a file about to be sent (compose)', async () => {
    render(<AttachmentPreviewDialog attachment={PNG} kind="image" loadContent={loadContent} onClose={vi.fn()} />);
    await screen.findByTestId('attachment-preview-image');
    expect(screen.queryByTestId('attachment-preview-open')).toBeNull();
    expect(screen.queryByTestId('attachment-preview-download')).toBeNull();
  });

  it('closes on Escape', async () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    await screen.findByTestId('attachment-preview-image');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('does not ask the daemon to recognize text while the setting is off', async () => {
    renderDialog();
    await loadImage();
    await act(async () => {});
    expect(ocrCalls()).toHaveLength(0);
  });

  it('sends the picture, drawn as a PNG, to the daemon while the setting is on and lays the lines over it', async () => {
    settings.previewTextRecognition = true;
    renderDialog();
    await loadImage();
    const spans = await screen.findAllByTestId('attachment-ocr-line');
    expect(ocrCalls()).toHaveLength(1);
    expect(ocrCalls()[0][1]).toEqual({ image: SCAN_B64, mime: 'image/png' });
    expect(spans[0].textContent).toBe('Total 42');
  });

  it('does not recognize text on a platform without OCR, even with the setting on', async () => {
    setUA('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15');
    settings.previewTextRecognition = true;
    renderDialog();
    await loadImage();
    await act(async () => {});
    expect(ocrCalls()).toHaveLength(0);
  });

  it('says so in the dialog when Open in default app fails', async () => {
    renderDialog({ onOpen: vi.fn(async () => false) });
    await screen.findByTestId('attachment-preview-image');
    fireEvent.click(screen.getByTestId('attachment-preview-open'));
    expect((await screen.findByTestId('attachment-preview-open-error')).textContent).toBe("Couldn't open the file");
  });

  it('treats a daemon without the method as no OCR: picture, no text, no error', async () => {
    settings.previewTextRecognition = true;
    send.mockImplementation(async () => { throw new Error('unknown method: ocr_recognize_lines'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderDialog();
    await loadImage();
    await waitFor(() => expect(ocrCalls()).toHaveLength(1));
    await act(async () => {});
    expect(screen.queryAllByTestId('attachment-ocr-line')).toHaveLength(0);
    expect(screen.queryByText("Couldn't load a preview")).toBeNull();
    warn.mockRestore();
  });
});
