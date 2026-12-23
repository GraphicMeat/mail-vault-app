// pdf.js (pdfjs-dist, Apache-2.0) for the attachment viewer, loaded on first use so it stays out
// of the main bundle. The legacy build: the modern one needs URL.parse and Promise.withResolvers,
// which the WKWebView of the oldest macOS the app supports (11) and older WebKitGTK lack. Its
// worker is a same-origin bundled file (the CSP allows no blob: worker), and the CMaps, standard fonts, ICC profiles and wasm decoders it fetches by name are copied to
// `<base>pdfjs/` by the `pdfjsAssets` plugin in vite.config.js (served from node_modules in dev).

let loading = null;

/** The pdf.js module with its worker set. One import, however many callers race for it. */
export function loadPdfjs() {
  loading ??= Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    return pdfjs;
  }).catch((err) => {
    loading = null;
    throw err;
  });
  return loading;
}

const assetBase = () => `${import.meta.env?.BASE_URL ?? '/'}pdfjs/`;

/**
 * Open a PDF from its bytes. pdf.js detaches the buffer it is handed, so it gets a copy.
 * Resolves `{ doc, TextLayer, destroy }`; `destroy` ends the document and its worker work.
 */
export async function openPdfDocument(bytes) {
  const pdfjs = await loadPdfjs();
  const base = assetBase();
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    iccUrl: `${base}iccs/`,
    wasmUrl: `${base}wasm/`,
    // GPU canvases: on software ones WebKit needs over half a minute for a tall page with many
    // soft masks, about a second on these.
    enableHWA: true,
    // A mail attachment runs no scripts and fills no XFA forms.
    enableXfa: false,
    isEvalSupported: false,
  });
  const doc = await task.promise;
  return { doc, TextLayer: pdfjs.TextLayer, destroy: () => task.destroy() };
}
