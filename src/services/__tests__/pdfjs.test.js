import { describe, expect, it, vi } from 'vitest';

const getDocument = vi.fn(() => ({ promise: Promise.resolve({ numPages: 1 }), destroy: vi.fn() }));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ getDocument, GlobalWorkerOptions: {}, TextLayer: class {} }));
vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({ default: '/worker.mjs' }));

const { openPdfDocument } = await import('../pdfjs');

describe('openPdfDocument', () => {
  // Software canvases take over half a minute in WebKit on a tall page with many soft masks.
  it('draws on the GPU', async () => {
    await openPdfDocument(new Uint8Array([1]));
    expect(getDocument.mock.calls[0][0].enableHWA).toBe(true);
  });
});
