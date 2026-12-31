// @vitest-environment jsdom
//
// The attachment viewer images and PDFs share: zoom (buttons, Cmd/Ctrl+wheel,
// keys), a hand tool that drags the content, and an invisible text layer over
// the picture (PDF text from pdf.js, OCR lines from the daemon) that copies.
// jsdom lays nothing out: sizes are 0, so "fit" is 100% here, and pdf.js is a
// stub (no canvas, no DOMMatrix).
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

// pdf.js stand-in: two pages, page 1 with text, page 2 a scan (no text).
const { pdf } = vi.hoisted(() => ({ pdf: { open: null, rendered: [], textLayers: [] } }));
function fakeDoc(pages) {
  return {
    numPages: pages.length,
    getPage: async (n) => ({
      getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale, scale }),
      render: ({ canvas }) => { pdf.rendered.push({ page: n, canvas }); return { promise: Promise.resolve(), cancel() {} }; },
      getTextContent: async () => ({ items: pages[n - 1].map((str) => ({ str, hasEOL: true })) }),
      cleanup() {},
    }),
  };
}
class FakeTextLayer {
  constructor({ textContentSource, container }) { this.items = textContentSource.items; this.container = container; pdf.textLayers.push(this); }
  async render() {
    for (const { str } of this.items) {
      const span = document.createElement('span');
      span.textContent = str;
      this.container.appendChild(span);
    }
  }
  update() {}
  cancel() {}
}
vi.mock('../../services/pdfjs', () => ({
  openPdfDocument: (...args) => pdf.open(...args),
}));

const { AttachmentViewer } = await import('../email/AttachmentViewer');

const PNG_B64 = 'iVBORw0KGgo=';
const PDF_B64 = 'JVBERi0xLjQK';

function renderImage(props = {}) {
  return render(<AttachmentViewer kind="image" base64={PNG_B64} mime="image/png" alt="photo.png" {...props} />);
}
// jsdom decodes nothing: give the <img> a size and say it loaded.
function loadImage(width = 800, height = 600) {
  const img = screen.getByTestId('attachment-preview-image');
  Object.defineProperty(img, 'naturalWidth', { value: width, configurable: true });
  Object.defineProperty(img, 'naturalHeight', { value: height, configurable: true });
  fireEvent.load(img);
}
// What the canvas the OCR picture is drawn on saw, and the PNG it hands over ('scan').
const SCAN_B64 = btoa('scan');
let drawn;
const stage = () => screen.getByTestId('attachment-viewer-stage');
const scale = () => Number(stage().getAttribute('data-scale'));

beforeEach(() => {
  pdf.rendered = [];
  pdf.textLayers = [];
  pdf.open = vi.fn(async () => ({ doc: fakeDoc([['Invoice 42', 'Total 10 EUR'], []]), TextLayer: FakeTextLayer, destroy: vi.fn() }));
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  drawn = [];
  HTMLCanvasElement.prototype.getContext = function getContext() {
    const canvas = this;
    return {
      fillStyle: null,
      fillRect(...a) { drawn.push(['fillRect', this.fillStyle, ...a]); },
      drawImage(img, ...a) { drawn.push(['drawImage', img.tagName, ...a, canvas.width, canvas.height]); },
    };
  };
  HTMLCanvasElement.prototype.toBlob = function toBlob(cb, type) {
    drawn.push(['toBlob', type, this.width, this.height]);
    cb(new Blob(['scan'], { type: 'image/png' }));
  };
});
afterEach(() => { cleanup(); });

describe('zoom', () => {
  it('zooms in, out and back to fit from the toolbar', () => {
    renderImage();
    expect(scale()).toBe(1);
    fireEvent.click(screen.getByTestId('attachment-viewer-zoom-in'));
    expect(scale()).toBeCloseTo(1.25);
    expect(screen.getByTestId('attachment-viewer-percent').textContent).toBe('125%');
    fireEvent.click(screen.getByTestId('attachment-viewer-zoom-out'));
    fireEvent.click(screen.getByTestId('attachment-viewer-zoom-out'));
    expect(scale()).toBeCloseTo(0.8);
    fireEvent.click(screen.getByTestId('attachment-viewer-fit'));
    expect(scale()).toBe(1);
  });

  it('zooms with Ctrl/Cmd+wheel (and trackpad pinch) and keeps the page from zooming', () => {
    renderImage();
    const viewport = screen.getByTestId('attachment-viewer-viewport');
    const notPrevented = fireEvent.wheel(viewport, { deltaY: -100, ctrlKey: true, clientX: 10, clientY: 10 });
    expect(notPrevented).toBe(false);
    expect(scale()).toBeGreaterThan(1);
  });

  it('leaves a plain wheel to scroll', () => {
    renderImage();
    const viewport = screen.getByTestId('attachment-viewer-viewport');
    const notPrevented = fireEvent.wheel(viewport, { deltaY: -100 });
    expect(notPrevented).toBe(true);
    expect(scale()).toBe(1);
  });

  it('zooms with Cmd/Ctrl + = / - / 0', () => {
    renderImage();
    fireEvent.keyDown(window, { key: '=', metaKey: true });
    expect(scale()).toBeCloseTo(1.25);
    fireEvent.keyDown(window, { key: '-', ctrlKey: true });
    fireEvent.keyDown(window, { key: '-', ctrlKey: true });
    expect(scale()).toBeCloseTo(0.8);
    fireEvent.keyDown(window, { key: '0', metaKey: true });
    expect(scale()).toBe(1);
  });
});

describe('fit to window', () => {
  // A window with real sizes, and a stage that answers where the scroll puts it.
  let win;
  let resized;
  let spies;
  beforeEach(() => {
    win = { width: 1032, height: 832, scrollTop: 0 };
    const isViewport = (el) => el.dataset?.testid === 'attachment-viewer-viewport';
    spies = [
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function w() { return isViewport(this) ? win.width : 0; }),
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function h() { return isViewport(this) ? win.height : 0; }),
      vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(() => win.scrollTop),
      vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation((v) => { win.scrollTop = v; }),
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function box() {
        const top = this.dataset?.testid === 'attachment-viewer-stage' ? 16 - win.scrollTop : 0;
        return { left: 0, top, width: 0, height: 0, right: 0, bottom: top };
      }),
    ];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) { resized = cb; }
      observe() {}
      disconnect() {}
    });
  });
  afterEach(() => { spies.forEach((s) => s.mockRestore()); vi.unstubAllGlobals(); });

  const openPdf = async (sizes) => {
    const doc = fakeDoc(sizes.map(() => ['Text']));
    const getPage = doc.getPage;
    doc.getPage = async (n) => ({
      ...(await getPage(n)),
      getViewport: ({ scale: s }) => ({ width: sizes[n - 1][0] * s, height: sizes[n - 1][1] * s, scale: s }),
    });
    pdf.open = vi.fn(async () => ({ doc, TextLayer: FakeTextLayer, destroy: vi.fn() }));
    render(<AttachmentViewer kind="pdf" base64={PDF_B64} mime="application/pdf" alt="book.pdf" />);
    await screen.findAllByTestId('attachment-pdf-page');
    await act(async () => {});
  };
  const pageWidths = () => screen.getAllByTestId('attachment-pdf-page').map((p) => parseFloat(p.style.width));

  it('fits the widest page of a PDF, not the first', async () => {
    await openPdf([[400, 600], [800, 600], [400, 600]]);
    await waitFor(() => expect(pageWidths()).toEqual([500, 1000, 500]));
    fireEvent.click(screen.getByTestId('attachment-viewer-zoom-in'));
    fireEvent.click(screen.getByTestId('attachment-viewer-fit'));
    expect(Math.max(...pageWidths())).toBe(1000);
    expect(screen.getByTestId('attachment-viewer-percent').textContent).toBe('125%');
  });

  it('fits again when the window changes size, until the reader zooms', async () => {
    await openPdf([[400, 600], [800, 600]]);
    win.width = 632;
    act(() => resized());
    expect(scale()).toBeCloseTo(0.75);
    fireEvent.click(screen.getByTestId('attachment-viewer-zoom-in'));
    win.width = 1032;
    act(() => resized());
    expect(scale()).toBeCloseTo(0.9375);
  });

  it('keeps the place in the document when it fits', async () => {
    await openPdf([[800, 600], [800, 600]]);
    expect(win.scrollTop).toBe(0);
    win.scrollTop = 1000;
    win.width = 632; // 125% -> 75%
    act(() => resized());
    expect(win.scrollTop).toBeCloseTo(600);
  });

  it('fits a picture that needs less than 10%, and does not grow it on zoom out', () => {
    renderImage();
    loadImage(20000, 1000);
    expect(scale()).toBeCloseTo(0.05);
    fireEvent.click(screen.getByTestId('attachment-viewer-zoom-out'));
    expect(scale()).toBeCloseTo(0.05);
  });

  it('fits a picture that loads the moment it is shown', () => {
    // A small file is decoded before React's passive effects run.
    const load = ({ target }) => {
      Object.defineProperty(target, 'naturalWidth', { value: 2000, configurable: true });
      Object.defineProperty(target, 'naturalHeight', { value: 100, configurable: true });
      target.dispatchEvent(new Event('load'));
    };
    function LoadsAtOnce({ children }) {
      const ref = React.useRef(null);
      React.useLayoutEffect(() => { load({ target: ref.current.querySelector('img') }); }, []);
      return <div ref={ref}>{children}</div>;
    }
    render(<LoadsAtOnce><AttachmentViewer kind="image" base64={PNG_B64} mime="image/png" alt="photo.png" /></LoadsAtOnce>);
    expect(scale()).toBeCloseTo(0.5);
  });

  it('keeps room for the scroll bar of a PDF, so the bar never changes the fit', async () => {
    await openPdf([[800, 600]]);
    expect(screen.getByTestId('attachment-viewer-viewport').className).toContain('[scrollbar-gutter:stable]');
  });

  it('forgets the zoom point of a step that changed nothing', () => {
    renderImage();
    loadImage(20000, 1000);
    fireEvent.click(screen.getByTestId('attachment-viewer-zoom-out')); // already the smallest
    win.scrollTop = 100;
    fireEvent.click(screen.getByTestId('attachment-viewer-zoom-in'));
    // The centre of the window (416) stays: (416 - 16 + 100) * 1.25 + 16 - 416.
    expect(win.scrollTop).toBeCloseTo(225);
  });
});

describe('hand tool', () => {
  const fakeScroll = (el) => {
    const pos = { left: 0, top: 0 };
    Object.defineProperty(el, 'scrollLeft', { get: () => pos.left, set: (v) => { pos.left = v; }, configurable: true });
    Object.defineProperty(el, 'scrollTop', { get: () => pos.top, set: (v) => { pos.top = v; }, configurable: true });
    return pos;
  };

  it('drags the content around', () => {
    renderImage();
    fireEvent.click(screen.getByTestId('attachment-viewer-hand'));
    const viewport = screen.getByTestId('attachment-viewer-viewport');
    const pos = fakeScroll(viewport);
    pos.left = 100; pos.top = 100;
    fireEvent.mouseDown(viewport, { button: 0, clientX: 200, clientY: 200 });
    fireEvent.mouseMove(window, { clientX: 160, clientY: 170 });
    fireEvent.mouseUp(window, { clientX: 160, clientY: 170 });
    expect(pos.left).toBe(140);
    expect(pos.top).toBe(130);
  });

  it('does not drag in select mode, so text can be selected', () => {
    renderImage();
    fireEvent.click(screen.getByTestId('attachment-viewer-select'));
    const viewport = screen.getByTestId('attachment-viewer-viewport');
    const pos = fakeScroll(viewport);
    fireEvent.mouseDown(viewport, { button: 0, clientX: 200, clientY: 200 });
    fireEvent.mouseMove(window, { clientX: 160, clientY: 170 });
    fireEvent.mouseUp(window);
    expect(pos.left).toBe(0);
    expect(pos.top).toBe(0);
  });
});

describe('recognized text on an image', () => {
  const LINES = [
    { text: 'Hello there', x: 0.1, y: 0.1, w: 0.5, h: 0.05 },
    { text: 'Second line', x: 0.1, y: 0.2, w: 0.4, h: 0.05 },
  ];

  it('asks for nothing while recognition is off', async () => {
    const onRecognize = vi.fn(async () => ({ supported: true, reason: null, lines: LINES }));
    renderImage({ recognizeText: false, onRecognize });
    loadImage();
    await act(async () => {});
    expect(onRecognize).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId('attachment-ocr-line')).toHaveLength(0);
  });

  it('lays the lines over the picture as selectable text', async () => {
    const onRecognize = vi.fn(async () => ({ supported: true, reason: null, lines: LINES }));
    renderImage({ recognizeText: true, onRecognize });
    loadImage();
    const spans = await screen.findAllByTestId('attachment-ocr-line');
    // The decoded picture drawn on white, as a PNG: not the file's own bytes.
    expect(onRecognize).toHaveBeenCalledWith(SCAN_B64, 'image/png');
    expect(onRecognize).not.toHaveBeenCalledWith(PNG_B64, expect.anything());
    expect(spans.map((s) => s.textContent)).toEqual(['Hello there', 'Second line']);
    expect(spans[0].style.left).toBe('10%');
    expect(spans[0].style.top).toBe('10%');
  });

  it('sends the picture drawn on white with its longest side clamped to 4096px', async () => {
    const onRecognize = vi.fn(async () => ({ supported: true, reason: null, lines: LINES }));
    renderImage({ recognizeText: true, onRecognize });
    loadImage(8192, 2048);
    await waitFor(() => expect(onRecognize).toHaveBeenCalledTimes(1));
    expect(drawn).toEqual([
      ['fillRect', '#ffffff', 0, 0, 4096, 1024],
      ['drawImage', 'IMG', 0, 0, 4096, 1024, 4096, 1024],
      ['toBlob', 'image/png', 4096, 1024],
    ]);
    expect(onRecognize).toHaveBeenCalledWith(SCAN_B64, 'image/png');
  });

  it('copies the recognized text', async () => {
    renderImage({ recognizeText: true, onRecognize: async () => ({ supported: true, reason: null, lines: LINES }) });
    loadImage();
    await screen.findAllByTestId('attachment-ocr-line');
    fireEvent.click(screen.getByTestId('attachment-viewer-copy-text'));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Hello there\nSecond line'));
  });

  it('shows nothing, and no error, where the platform cannot recognize text', async () => {
    const onRecognize = vi.fn(async () => ({ supported: false, reason: 'unsupported-platform', lines: [] }));
    renderImage({ recognizeText: true, onRecognize });
    loadImage();
    await waitFor(() => expect(onRecognize).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryAllByTestId('attachment-ocr-line')).toHaveLength(0);
    expect(screen.queryByTestId('attachment-viewer-error')).toBeNull();
    expect(screen.getByTestId('attachment-preview-image')).toBeTruthy();
  });

  it('keeps the picture when recognition fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderImage({ recognizeText: true, onRecognize: async () => { throw new Error('unknown method'); } });
    loadImage();
    await act(async () => {});
    expect(screen.queryAllByTestId('attachment-ocr-line')).toHaveLength(0);
    expect(screen.getByTestId('attachment-preview-image')).toBeTruthy();
    warn.mockRestore();
  });
});

describe('PDF', () => {
  it('renders every page to a canvas with a text layer from pdf.js', async () => {
    render(<AttachmentViewer kind="pdf" base64={PDF_B64} mime="application/pdf" alt="invoice.pdf" />);
    const pages = await screen.findAllByTestId('attachment-pdf-page');
    expect(pages).toHaveLength(2);
    await waitFor(() => expect(pdf.rendered.map((r) => r.page).sort()).toEqual([1, 2]));
    expect(pages[0].querySelector('canvas')).toBeTruthy();
    await waitFor(() => expect(pages[0].querySelector('.textLayer').textContent).toContain('Invoice 42'));
    // A fresh buffer per open: pdf.js detaches the one it is handed.
    expect(pdf.open.mock.calls[0][0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(pdf.open.mock.calls[0][0].slice(0, 4))).toEqual([0x25, 0x50, 0x44, 0x46]);
  });

  it('spins on a page until it is drawn, and never shows it as a white sheet', async () => {
    let finish;
    const doc = fakeDoc([['Invoice 42']]);
    const getPage = doc.getPage;
    doc.getPage = async (n) => ({
      ...(await getPage(n)),
      render: () => ({ promise: new Promise((resolve) => { finish = resolve; }), cancel() {} }),
    });
    pdf.open = vi.fn(async () => ({ doc, TextLayer: FakeTextLayer, destroy: vi.fn() }));
    render(<AttachmentViewer kind="pdf" base64={PDF_B64} mime="application/pdf" alt="a.pdf" />);
    const page = await screen.findByTestId('attachment-pdf-page');
    await waitFor(() => expect(finish).toBeTruthy());
    expect(screen.getByTestId('attachment-pdf-page-loading')).toBeTruthy();
    expect(page.className).not.toContain('bg-white');
    await act(async () => finish());
    expect(screen.queryByTestId('attachment-pdf-page-loading')).toBeNull();
    expect(page.className).toContain('bg-white');
    expect(page.querySelector('canvas')).toBeTruthy();
  });

  it('says a page could not be shown instead of spinning on it', async () => {
    const doc = fakeDoc([['Invoice 42']]);
    const getPage = doc.getPage;
    doc.getPage = async (n) => ({
      ...(await getPage(n)),
      render: () => ({ promise: Promise.reject(new Error('bad page')), cancel() {} }),
    });
    pdf.open = vi.fn(async () => ({ doc, TextLayer: FakeTextLayer, destroy: vi.fn() }));
    render(<AttachmentViewer kind="pdf" base64={PDF_B64} mime="application/pdf" alt="a.pdf" />);
    expect(await screen.findByTestId('attachment-pdf-page-error')).toBeTruthy();
    expect(screen.queryByTestId('attachment-pdf-page-loading')).toBeNull();
  });

  it('draws a huge page whole at a low resolution first, then only the part on screen sharp', async () => {
    const doc = fakeDoc([['Guide']]);
    const getPage = doc.getPage;
    const renders = [];
    const recordedBBoxes = {
      isEmpty: (i) => i === 0, minX: () => 0, maxX: () => 1,
      minY: (i) => (i === 1 ? 0 : 0.9), maxY: (i) => (i === 1 ? 0.05 : 1),
    };
    doc.getPage = async (n) => ({
      ...(await getPage(n)),
      recordedBBoxes,
      getViewport: ({ scale: s }) => ({ width: 1200 * s, height: 20000 * s, scale: s }),
      render: (args) => { renders.push({ ...args, pixels: args.canvas.width * args.canvas.height, height: args.canvas.height }); return { promise: Promise.resolve(), cancel() {} }; },
    });
    pdf.open = vi.fn(async () => ({ doc, TextLayer: FakeTextLayer, destroy: vi.fn() }));
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function box() {
      const of = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
      if (this.dataset?.testid === 'attachment-pdf-page') return of(0, 0, 1200, 20000);
      if (this.dataset?.testid === 'attachment-viewer-viewport') return of(0, 0, 1200, 800);
      return of(0, 0, 0, 0);
    });
    try {
      render(<AttachmentViewer kind="pdf" base64={PDF_B64} mime="application/pdf" alt="a.pdf" />);
      const page = await screen.findByTestId('attachment-pdf-page');
      await waitFor(() => expect(renders).toHaveLength(2));
      const [whole, sharp] = renders;
      expect(whole.pixels).toBeLessThanOrEqual(4_000_000);
      expect(whole.recordOperations).toBe(true);
      expect(sharp.height).toBeLessThanOrEqual(1200);
      expect(sharp.transform[0]).toBe(1);
      // Steps that draw nothing, or only elsewhere on the page, are not run again.
      expect([0, 1, 2].map((i) => sharp.operationsFilter(i))).toEqual([false, true, false]);
      await waitFor(() => expect(page.querySelectorAll('canvas')).toHaveLength(2));
    } finally {
      rect.mockRestore();
    }
  });

  it('copies the text of every page', async () => {
    render(<AttachmentViewer kind="pdf" base64={PDF_B64} mime="application/pdf" alt="invoice.pdf" />);
    await screen.findAllByTestId('attachment-pdf-page');
    fireEvent.click(screen.getByTestId('attachment-viewer-copy-text'));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
    expect(navigator.clipboard.writeText.mock.calls[0][0]).toContain('Invoice 42\nTotal 10 EUR');
  });

  it('recognizes a scanned page only while recognition is on', async () => {
    const onRecognize = vi.fn(async () => ({ supported: true, reason: null, lines: [{ text: 'Scanned words', x: 0, y: 0, w: 0.5, h: 0.05 }] }));
    const { rerender } = render(<AttachmentViewer kind="pdf" base64={PDF_B64} mime="application/pdf" alt="scan.pdf"
      recognizeText={false} onRecognize={onRecognize} />);
    await screen.findAllByTestId('attachment-pdf-page');
    await act(async () => {});
    expect(onRecognize).not.toHaveBeenCalled();

    rerender(<AttachmentViewer kind="pdf" base64={PDF_B64} mime="application/pdf" alt="scan.pdf"
      recognizeText onRecognize={onRecognize} />);
    await waitFor(() => expect(onRecognize).toHaveBeenCalledTimes(1));
    // Page 1 has its own text: only the scanned page 2 goes to OCR, as a PNG.
    expect(onRecognize.mock.calls[0][1]).toBe('image/png');
    expect(onRecognize.mock.calls[0][0]).toBe(SCAN_B64);
    const spans = await screen.findAllByTestId('attachment-ocr-line');
    expect(spans.map((s) => s.textContent)).toEqual(['Scanned words']);
  });
});

describe('review fixes', () => {
  const LINE = [{ text: 'Seen', x: 0, y: 0, w: 0.2, h: 0.05 }];
  const OK = { supported: true, reason: null, lines: LINE };

  it('drops queued page recognition once it is turned off, and asks again when it is back on', async () => {
    pdf.open = vi.fn(async () => ({ doc: fakeDoc([[], []]), TextLayer: FakeTextLayer, destroy: vi.fn() }));
    let release;
    const onRecognize = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { release = () => r(OK); }))
      .mockImplementation(async () => OK);
    const view = (on) => <AttachmentViewer kind="pdf" base64={PDF_B64} mime="application/pdf" alt="scan.pdf"
      recognizeText={on} onRecognize={onRecognize} />;
    const { rerender } = render(view(true));
    await waitFor(() => expect(onRecognize).toHaveBeenCalledTimes(1));
    rerender(view(false));
    await act(async () => { release(); });
    await act(async () => {});
    expect(onRecognize).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('attachment-viewer-recognizing')).toBeNull();

    rerender(view(true));
    await waitFor(() => expect(onRecognize).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(onRecognize).toHaveBeenCalledTimes(2);
  });

  it('asks again after a failed call instead of giving up for good', async () => {
    const onRecognize = vi.fn()
      .mockResolvedValueOnce({ supported: false, reason: 'failed', lines: [] })
      .mockResolvedValue(OK);
    const { rerender } = renderImage({ recognizeText: true, onRecognize });
    loadImage();
    await waitFor(() => expect(onRecognize).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryAllByTestId('attachment-ocr-line')).toHaveLength(0);
    rerender(<AttachmentViewer kind="image" base64={PNG_B64} mime="image/png" alt="photo.png" recognizeText={false} onRecognize={onRecognize} />);
    rerender(<AttachmentViewer kind="image" base64={PNG_B64} mime="image/png" alt="photo.png" recognizeText onRecognize={onRecognize} />);
    expect((await screen.findAllByTestId('attachment-ocr-line'))[0].textContent).toBe('Seen');
    expect(onRecognize).toHaveBeenCalledTimes(2);
  });

  it('stops asking once the daemon says the platform cannot', async () => {
    const onRecognize = vi.fn(async () => ({ supported: false, reason: 'unsupported-platform', lines: [] }));
    const { rerender } = renderImage({ recognizeText: true, onRecognize });
    loadImage();
    await waitFor(() => expect(onRecognize).toHaveBeenCalledTimes(1));
    rerender(<AttachmentViewer kind="image" base64={PNG_B64} mime="image/png" alt="photo.png" recognizeText={false} onRecognize={onRecognize} />);
    rerender(<AttachmentViewer kind="image" base64={PNG_B64} mime="image/png" alt="photo.png" recognizeText onRecognize={onRecognize} />);
    await act(async () => {});
    await act(async () => {});
    expect(onRecognize).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('attachment-viewer-recognizing')).toBeNull();
  });

  it('recognizes text under StrictMode (effects mounted twice)', async () => {
    const onRecognize = vi.fn(async () => OK);
    render(<React.StrictMode>
      <AttachmentViewer kind="image" base64={PNG_B64} mime="image/png" alt="photo.png" recognizeText onRecognize={onRecognize} />
    </React.StrictMode>);
    loadImage();
    expect((await screen.findAllByTestId('attachment-ocr-line'))[0].textContent).toBe('Seen');
    await waitFor(() => expect(screen.queryByTestId('attachment-viewer-recognizing')).toBeNull());
  });

  it('lets go of a held Space when the window loses focus', () => {
    renderImage();
    fireEvent.click(screen.getByTestId('attachment-viewer-select'));
    const viewport = screen.getByTestId('attachment-viewer-viewport');
    fireEvent.keyDown(document.body, { key: ' ' });
    expect(viewport.getAttribute('data-tool')).toBe('hand');
    fireEvent.blur(window);
    expect(viewport.getAttribute('data-tool')).toBe('select');
  });

  it('names the zoom level for screen readers', () => {
    renderImage();
    fireEvent.click(screen.getByTestId('attachment-viewer-zoom-in'));
    expect(screen.getByTestId('attachment-viewer-percent').getAttribute('aria-label')).toBe('Zoom 125%, show at actual size');
  });

  it('scales the gap between pages with the zoom', async () => {
    render(<AttachmentViewer kind="pdf" base64={PDF_B64} mime="application/pdf" alt="invoice.pdf" />);
    await screen.findAllByTestId('attachment-pdf-page');
    expect(screen.getByTestId('attachment-preview-pdf').style.gap).toBe('12px');
    fireEvent.click(screen.getByTestId('attachment-viewer-zoom-in'));
    expect(screen.getByTestId('attachment-preview-pdf').style.gap).toBe('15px');
  });
});
