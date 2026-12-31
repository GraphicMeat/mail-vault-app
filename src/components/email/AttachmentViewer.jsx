import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ZoomIn, ZoomOut, Maximize, Hand, TextCursor, Copy, Check, ScanText } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { getCleanBase64 } from '../../services/attachmentUtils';
import { openPdfDocument } from '../../services/pdfjs';
import { captureZoomKeys } from '../../utils/zoomShortcut';
import '../../styles/attachment-viewer.css';

/**
 * One viewer for the previewable attachments (images and PDFs), shared by the
 * reading pane's and compose's preview. Pure props: the caller owns the bytes,
 * the setting and the daemon call.
 *
 * - Zoom: toolbar (-, %, +, fit), Cmd/Ctrl+wheel and trackpad pinch (Chromium
 *   sends ctrl+wheel, WebKit gesture events) anchored at the pointer, and
 *   Cmd/Ctrl + = / - / 0 (0 = fit).
 * - Tools: Select (text selects and copies) or Hand (drag moves the content);
 *   Space held is a Hand for as long as it is held.
 * - Text: a PDF page with text gets pdf.js's invisible text layer. An image, or
 *   a PDF page without text (a scan), gets recognized lines from `onRecognize`
 *   while `recognizeText` is on, laid over the picture the same way.
 *
 * @param {'image'|'pdf'} kind
 * @param {string|null} base64        the file, null while it loads
 * @param {string} mime
 * @param {string} alt
 * @param {string|null} [error]       shown instead of the content
 * @param {React.ReactNode} [title]   left of the toolbar
 * @param {React.ReactNode} [actions] right of the toolbar (open, download, close)
 * @param {boolean} [recognizeText]
 * @param {(base64: string, mime: string) => Promise<{supported: boolean, lines: Array}>} [onRecognize]
 * @param {boolean} [recognizeAvailable] the platform can recognize text: shows the toolbar switch
 * @param {(on: boolean) => void} [onToggleRecognizeText]
 */

const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const STEP = 1.25;
const PAD = 16;
const PAGE_GAP = 12;
// Largest canvas drawn for a page on screen, and for a page sent to OCR.
const MAX_CANVAS_PIXELS = 16_777_216;
// A page too big for that is drawn whole at this size, and sharp only where it is on screen.
const COARSE_PIXELS = 4_000_000;
const OCR_MAX_PIXELS = 8_000_000;
const RERENDER_DELAY = 150;

const pct = (v) => `${+(v * 100).toFixed(4)}%`;

export function base64ToBytes(base64) {
  const binary = atob(getCleanBase64(base64));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const pageText = (content) => (content?.items || [])
  .map((item) => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('');
// A page with (almost) no text of its own is a scan or a picture.
const hasOwnText = (content) => pageText(content).replace(/\s/g, '').length >= 3;
const linesText = (lines) => (lines || []).map((l) => l.text).join('\n');

// Longest side of a picture sent to OCR.
const OCR_MAX_SIDE = 4096;

/**
 * A decoded <img> as the PNG the daemon reads: drawn as shown (the browser has applied its EXIF
 * orientation, so the boxes match the screen), on white (a transparent PNG otherwise reads as
 * black on black to Windows OCR), its longest side clamped to OCR_MAX_SIDE.
 */
export function rasterizeForOcr(img, width, height) {
  const k = Math.min(1, OCR_MAX_SIDE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * k));
  canvas.height = Math.max(1, Math.round(height * k));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2d canvas for text recognition');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** Give a canvas's bitmap back now: WebKit holds detached canvases' memory until GC. */
function freeCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}
function clearHolder(holder) {
  if (!holder) return;
  holder.querySelectorAll('canvas').forEach(freeCanvas);
  holder.replaceChildren();
}

function canvasToBase64(canvas) {
  return new Promise((resolve, reject) => {
    if (!canvas.toBlob) { reject(new Error('canvas.toBlob unavailable')); return; }
    canvas.toBlob((blob) => {
      if (!blob) { reject(new Error('empty canvas')); return; }
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    }, 'image/png');
  });
}

let measureCtx;
function measureAt100px(text) {
  if (measureCtx === undefined) {
    try {
      measureCtx = /jsdom/i.test(navigator.userAgent) ? null : document.createElement('canvas').getContext('2d');
    } catch {
      measureCtx = null;
    }
  }
  if (typeof measureCtx?.measureText !== 'function') return 0;
  measureCtx.font = '100px sans-serif';
  return measureCtx.measureText(text).width || 0;
}

/** Recognized lines as transparent text over a picture `width` x `height` px on screen. */
function OcrLayer({ lines, width, height }) {
  const measured = useMemo(() => lines.map((l) => measureAt100px(l.text)), [lines]);
  return (
    <div className="attachment-ocr-layer" data-testid="attachment-ocr-layer">
      {lines.map((line, i) => {
        const fontSize = Math.max(1, line.h * height);
        const natural = (measured[i] * fontSize) / 100;
        const scaleX = natural > 0 && width > 0 ? (line.w * width) / natural : 1;
        return (
          <React.Fragment key={i}>
            <span
              data-testid="attachment-ocr-line"
              style={{ left: pct(line.x), top: pct(line.y), fontSize: `${fontSize}px`, transform: `scaleX(${scaleX})` }}
            >{line.text}</span>
            <br />
          </React.Fragment>
        );
      })}
    </div>
  );
}

const useVisible = (ref, rootRef) => {
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !ref.current) return undefined;
    const io = new IntersectionObserver((entries) => {
      setVisible(entries.some((e) => e.isIntersecting));
    }, { root: rootRef.current, rootMargin: '300px 0px' });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [ref, rootRef]);
  return visible;
};

/**
 * The part of a page on screen, with some room above and below, in px of the page. Null when none
 * of it is.
 */
function sliceOnScreen(page, view) {
  const room = view.height / 4;
  const left = Math.max(0, view.left - page.left);
  const top = Math.max(0, view.top - room - page.top);
  const width = Math.min(page.width, view.right - page.left) - left;
  const height = Math.min(page.height, view.bottom + room - page.top) - top;
  return width > 0 && height > 0 ? { left, top, width, height } : null;
}

/** One PDF page: a canvas at the settled zoom, pdf.js's text layer, OCR lines for a scan. */
function PdfPage({ doc, TextLayer, number, size, scale, renderScale, viewportRef, textCache, ocrLines, onScanned, onVisibility }) {
  const t = useT();
  const ref = useRef(null);
  const holderRef = useRef(null);
  const sharpRef = useRef(null);
  const [drawn, setDrawn] = useState(null); // 'full', 'coarse' (sharp only where on screen) or 'failed'
  const textRef = useRef(null);
  const visible = useVisible(ref, viewportRef);
  const [scanned, setScanned] = useState(false);

  useEffect(() => {
    onVisibility(number, visible);
  }, [number, visible, onVisibility]);
  // A page out of view keeps no bitmap.
  useEffect(() => {
    if (visible) return;
    clearHolder(holderRef.current);
    setDrawn(null);
  }, [visible]);
  useEffect(() => {
    if (drawn !== 'coarse') clearHolder(sharpRef.current);
  }, [drawn]);
  useEffect(() => {
    const holders = [holderRef.current, sharpRef.current];
    return () => holders.forEach(clearHolder);
  }, []);

  useEffect(() => {
    if (!visible) return undefined;
    let cancelled = false;
    let task = null;
    let canvas = null;
    (async () => {
      const page = await doc.getPage(number);
      if (cancelled) return;
      const viewport = page.getViewport({ scale: renderScale });
      const dpr = window.devicePixelRatio || 1;
      const area = viewport.width * viewport.height;
      const coarse = area * dpr * dpr > MAX_CANVAS_PIXELS;
      const out = coarse ? Math.sqrt(COARSE_PIXELS / area) : dpr;
      canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width * out));
      canvas.height = Math.max(1, Math.floor(viewport.height * out));
      // Coarse is the same size at every zoom: the one on screen stretches.
      if (coarse && Math.abs((holderRef.current?.firstChild?.width ?? 0) - canvas.width) < 2) { freeCanvas(canvas); return; }
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      canvas.style.display = 'block';
      task = page.render({
        canvas, viewport, transform: out !== 1 ? [out, 0, 0, out, 0, 0] : undefined,
        // Where each step draws, so the sharp part below runs only its own steps.
        recordOperations: coarse,
      });
      await task.promise;
      // The old bitmap stays up, stretched, until the sharper one is ready.
      if (cancelled || !holderRef.current) { freeCanvas(canvas); return; }
      clearHolder(holderRef.current);
      holderRef.current.appendChild(canvas);
      canvas = null;
      setDrawn(coarse ? 'coarse' : 'full');
    })().catch((err) => {
      freeCanvas(canvas);
      if (cancelled || err?.name === 'RenderingCancelledException') return;
      console.warn('[Attachment] PDF page render failed:', err);
      setDrawn((was) => was ?? 'failed');
    });
    return () => {
      cancelled = true;
      task?.cancel?.();
    };
  }, [doc, number, renderScale, visible]);

  // A page drawn coarse gets its part on screen redrawn sharp, again once a scroll settles.
  useEffect(() => {
    if (drawn !== 'coarse') return undefined;
    const vp = viewportRef.current;
    let timer = null;
    let task = null;
    let run = 0;
    const draw = async () => {
      task?.cancel?.();
      const mine = ++run;
      const box = ref.current?.getBoundingClientRect();
      const slice = box && vp && sliceOnScreen(box, vp.getBoundingClientRect());
      if (!slice) return;
      const canvas = document.createElement('canvas');
      try {
        const page = await doc.getPage(number);
        if (mine !== run) return;
        const viewport = page.getViewport({ scale: renderScale });
        const out = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / (slice.width * slice.height)));
        canvas.width = Math.max(1, Math.floor(slice.width * out));
        canvas.height = Math.max(1, Math.floor(slice.height * out));
        const part = { left: slice.left / box.width, top: slice.top / box.height, width: slice.width / box.width, height: slice.height / box.height };
        Object.assign(canvas.style, { position: 'absolute', left: pct(part.left), top: pct(part.top), width: pct(part.width), height: pct(part.height) });
        const steps = page.recordedBBoxes;
        task = page.render({
          canvas, viewport, transform: [out, 0, 0, out, -slice.left * out, -slice.top * out],
          operationsFilter: steps ? (i) => !steps.isEmpty(i)
            && steps.minX(i) <= part.left + part.width && steps.maxX(i) >= part.left
            && steps.minY(i) <= part.top + part.height && steps.maxY(i) >= part.top : null,
        });
        await task.promise;
        if (mine !== run || !sharpRef.current) { freeCanvas(canvas); return; }
        clearHolder(sharpRef.current);
        sharpRef.current.appendChild(canvas);
      } catch (err) {
        freeCanvas(canvas);
        if (mine === run && err?.name !== 'RenderingCancelledException') console.warn('[Attachment] PDF page part failed:', err);
      }
    };
    const later = () => { clearTimeout(timer); timer = setTimeout(draw, RERENDER_DELAY); };
    draw();
    vp?.addEventListener('scroll', later, { passive: true });
    window.addEventListener('resize', later);
    return () => {
      run++;
      clearTimeout(timer);
      task?.cancel?.();
      vp?.removeEventListener('scroll', later);
      window.removeEventListener('resize', later);
    };
  }, [doc, number, drawn, renderScale, viewportRef]);

  // The text layer is laid out in page units (`--total-scale-factor` scales it), so it is built once.
  const textBuilt = useRef(false);
  useEffect(() => {
    if (!visible || textBuilt.current) return undefined;
    textBuilt.current = true;
    let layer = null;
    let cancelled = false;
    (async () => {
      const page = await doc.getPage(number);
      let content = textCache.get(number);
      if (!content) {
        content = await page.getTextContent();
        textCache.set(number, content);
      }
      if (cancelled) return;
      if (!hasOwnText(content)) {
        setScanned(true);
        return;
      }
      if (!textRef.current || !TextLayer) return;
      textRef.current.replaceChildren();
      layer = new TextLayer({ textContentSource: content, container: textRef.current, viewport: page.getViewport({ scale: 1 }) });
      await layer.render();
    })().catch((err) => {
      textBuilt.current = false;
      if (!cancelled) console.warn('[Attachment] PDF text layer failed:', err);
    });
    return () => {
      cancelled = true;
      layer?.cancel?.();
      textBuilt.current = false;
    };
  }, [doc, number, visible, TextLayer, textCache]);

  useEffect(() => {
    if (visible && scanned) onScanned(number);
  }, [visible, scanned, number, onScanned]);

  const width = size.width * scale;
  const height = size.height * scale;
  return (
    <div
      ref={ref}
      className={`attachment-pdf-page relative shadow-sm shrink-0 ${drawn && drawn !== 'failed' ? 'bg-white' : 'bg-mail-bg'}`}
      data-testid="attachment-pdf-page"
      data-page={number}
      style={{ width, height, '--total-scale-factor': scale, '--scale-factor': scale }}
    >
      <div ref={holderRef} className="absolute inset-0" />
      <div ref={sharpRef} className="absolute inset-0" />
      {/* Sticky: in the middle of the window on a page taller than it. */}
      {!drawn && (
        <div className="absolute inset-0 flex justify-center items-start" role="status" aria-label={t('sidebar.loading')} data-testid="attachment-pdf-page-loading">
          <div className="sticky top-1/2 w-6 h-6 border-2 border-mail-accent border-t-transparent rounded-full animate-spin" />
        </div>
      )}
      {drawn === 'failed' && (
        <p className="absolute inset-0 flex items-center justify-center p-6 text-sm text-mail-danger" data-testid="attachment-pdf-page-error">
          {t('email.attachments.failedPreview')}
        </p>
      )}
      <div ref={textRef} className="textLayer" />
      {ocrLines?.length > 0 && <OcrLayer lines={ocrLines} width={width} height={height} />}
    </div>
  );
}

export function AttachmentViewer({
  kind, base64, mime, alt = '', error = null, title = null, actions = null,
  recognizeText = false, onRecognize, recognizeAvailable = false, onToggleRecognizeText,
}) {
  const t = useT();
  // A language change re-renders; it must not reopen the document.
  const tRef = useRef(t);
  tRef.current = t;
  const viewportRef = useRef(null);
  const stageRef = useRef(null);
  const imgRef = useRef(null);
  const [scale, setScaleState] = useState(1);
  const scaleRef = useRef(1);
  const [renderScale, setRenderScale] = useState(1);
  const [tool, setTool] = useState(kind === 'pdf' || recognizeText ? 'select' : 'hand');
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const [natural, setNatural] = useState(null); // image: its pixel size
  const [pdf, setPdf] = useState(null); // { doc, TextLayer, sizes }
  const [loadError, setLoadError] = useState(null);
  const [imageLines, setImageLines] = useState([]);
  const [ocrPages, setOcrPages] = useState({});
  const [busy, setBusy] = useState(0);
  const [copied, setCopied] = useState(false);
  const userZoomed = useRef(false);
  const pendingAnchor = useRef(null);
  // The scale the stage is laid out at (pendingAnchor is measured against it).
  const committedScale = useRef(1);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const cleanBase64 = useMemo(() => (base64 ? getCleanBase64(base64) : null), [base64]);

  // ---- zoom ----
  // Pages differ in size (a cover, then spreads): the widest one has to fit.
  const contentSize = useMemo(() => (kind === 'pdf'
    ? pdf?.sizes?.reduce((widest, size) => (size.width > widest.width ? size : widest))
    : natural), [kind, pdf, natural]);
  const fitScale = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp || !contentSize?.width || !contentSize?.height) return 1;
    const w = vp.clientWidth - PAD * 2;
    const h = vp.clientHeight - PAD * 2;
    if (w <= 0 || h <= 0) return 1;
    return kind === 'pdf'
      ? Math.min(2, w / contentSize.width)
      : Math.min(1, w / contentSize.width, h / contentSize.height);
  }, [contentSize, kind]);

  const setScale = useCallback((next, anchor) => {
    // Content that fits only below MIN_SCALE can still be zoomed out to its fit.
    const clamped = Math.min(MAX_SCALE, Math.max(Math.min(MIN_SCALE, fitScale()), next));
    const stage = stageRef.current;
    const vp = viewportRef.current;
    if (clamped === committedScale.current) {
      pendingAnchor.current = null; // nothing will move, so nothing would use it up
    } else if (stage && vp) {
      const vpRect = vp.getBoundingClientRect();
      const clientX = anchor?.clientX ?? vpRect.left + vp.clientWidth / 2;
      const clientY = anchor?.clientY ?? vpRect.top + vp.clientHeight / 2;
      if (pendingAnchor.current) {
        // Several steps before one paint (a fast wheel or pinch): the layout is still the
        // committed one, so the content point stays; only the pointer moves.
        pendingAnchor.current = { ...pendingAnchor.current, clientX, clientY };
      } else {
        const rect = stage.getBoundingClientRect();
        pendingAnchor.current = {
          x: (clientX - rect.left) / committedScale.current,
          y: (clientY - rect.top) / committedScale.current,
          clientX,
          clientY,
        };
      }
    }
    scaleRef.current = clamped;
    setScaleState(clamped);
  }, [fitScale]);

  const zoomBy = useCallback((factor, anchor) => {
    userZoomed.current = true;
    setScale(scaleRef.current * factor, anchor);
  }, [setScale]);
  const fit = useCallback(() => {
    userZoomed.current = false;
    pendingAnchor.current = null;
    // The line at the top of the window stays there.
    const top = viewportRef.current?.getBoundingClientRect().top ?? 0;
    setScale(fitScale(), { clientY: top + PAD });
    setRenderScale(scaleRef.current);
  }, [fitScale, setScale]);
  const actualSize = useCallback(() => {
    userZoomed.current = true;
    setScale(1);
  }, [setScale]);

  // Keep the point under the pointer (or the centre) where it was.
  useLayoutEffect(() => {
    committedScale.current = scale;
    const anchor = pendingAnchor.current;
    pendingAnchor.current = null;
    const stage = stageRef.current;
    const vp = viewportRef.current;
    if (!anchor || !stage || !vp) return;
    const rect = stage.getBoundingClientRect();
    vp.scrollLeft += rect.left + anchor.x * scale - anchor.clientX;
    vp.scrollTop += rect.top + anchor.y * scale - anchor.clientY;
  }, [scale]);

  // Fit when the content's size becomes known, and on window resizes until the reader zooms.
  useEffect(() => {
    if (!userZoomed.current) fit();
    const vp = viewportRef.current;
    if (!vp || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => { if (!userZoomed.current) fit(); });
    ro.observe(vp);
    return () => ro.disconnect();
  }, [fit]);

  // Pages redraw sharp once the zoom settles; until then the old bitmap stretches.
  useEffect(() => {
    if (renderScale === scale) return undefined;
    const id = setTimeout(() => setRenderScale(scale), RERENDER_DELAY);
    return () => clearTimeout(id);
  }, [scale, renderScale]);

  // Wheel and pinch: React's onWheel is passive, so preventDefault needs a native listener.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return undefined;
    let gestureBase = null;
    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (gestureBase != null) return; // WebKit pinch: the gesture events below drive it
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const delta = Math.max(-50, Math.min(50, e.deltaY * unit));
      zoomBy(Math.exp(-delta * 0.01), { clientX: e.clientX, clientY: e.clientY });
    };
    const onGestureStart = (e) => { e.preventDefault(); gestureBase = scaleRef.current; };
    const onGestureChange = (e) => {
      e.preventDefault();
      if (gestureBase == null) return;
      userZoomed.current = true;
      setScale(gestureBase * e.scale, { clientX: e.clientX, clientY: e.clientY });
    };
    const onGestureEnd = (e) => { e.preventDefault(); gestureBase = null; };
    vp.addEventListener('wheel', onWheel, { passive: false });
    vp.addEventListener('gesturestart', onGestureStart);
    vp.addEventListener('gesturechange', onGestureChange);
    vp.addEventListener('gestureend', onGestureEnd);
    return () => {
      vp.removeEventListener('wheel', onWheel);
      vp.removeEventListener('gesturestart', onGestureStart);
      vp.removeEventListener('gesturechange', onGestureChange);
      vp.removeEventListener('gestureend', onGestureEnd);
    };
  }, [zoomBy, setScale]);

  // Cmd/Ctrl + = / - / 0 zoom the content, not the window (on macOS the View
  // menu holds those keys; the shell forwards them while captured). Captured
  // once per viewer: refs, so a re-render never toggles the shell's capture.
  const zoomKeys = useRef({ zoomBy, fit });
  zoomKeys.current = { zoomBy, fit };
  useEffect(() => captureZoomKeys((step) => {
    if (step === 'in') zoomKeys.current.zoomBy(STEP);
    else if (step === 'out') zoomKeys.current.zoomBy(1 / STEP);
    else zoomKeys.current.fit();
  }), []);

  // Keys: Space for a temporary hand.
  useEffect(() => {
    const typing = (el) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(el.tagName));
    const onKeyDown = (e) => {
      if (e.metaKey || e.ctrlKey) return; // zoom keys: captureZoomKeys below
      if (e.key === ' ' && !e.repeat && !typing(e.target)) {
        e.preventDefault();
        setSpaceHeld(true);
      }
    };
    const onKeyUp = (e) => { if (e.key === ' ') setSpaceHeld(false); };
    // The keyup of a Space held while the window lost focus never arrives.
    const onBlur = () => setSpaceHeld(false);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [zoomBy, fit]);

  // ---- hand ----
  // Turning recognition on is asking for text to select.
  useEffect(() => { if (recognizeText) setTool('select'); }, [recognizeText]);
  const effectiveTool = spaceHeld ? 'hand' : tool;
  const onMouseDown = (e) => {
    if (effectiveTool !== 'hand' || e.button !== 0) return;
    const vp = viewportRef.current;
    if (!vp) return;
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY, left: vp.scrollLeft, top: vp.scrollTop };
    setPanning(true);
    const move = (ev) => {
      vp.scrollLeft = start.left - (ev.clientX - start.x);
      vp.scrollTop = start.top - (ev.clientY - start.y);
    };
    const up = () => {
      setPanning(false);
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  // ---- PDF ----
  useEffect(() => {
    if (kind !== 'pdf' || !cleanBase64) return undefined;
    let cancelled = false;
    let opened = null;
    setPdf(null);
    setLoadError(null);
    setOcrPages({});
    // Each page's text content, for the text layer and Copy text; read ahead in the background.
    const textCache = new Map();
    (async () => {
      opened = await openPdfDocument(base64ToBytes(cleanBase64));
      if (cancelled) { opened.destroy?.(); return; }
      // Page 1 shows at once; the others take its size until their own is read below.
      const first = (await opened.doc.getPage(1)).getViewport({ scale: 1 });
      if (cancelled) return;
      const sizes = Array.from({ length: opened.doc.numPages }, () => ({ width: first.width, height: first.height }));
      setPdf({ doc: opened.doc, TextLayer: opened.TextLayer, sizes, textCache });
      // Each page's real size, and its text (Copy text writes to the clipboard inside the
      // click, so the text is read ahead).
      try {
        const real = [...sizes];
        let differs = false;
        for (let n = 2; n <= opened.doc.numPages && !cancelled; n++) {
          const vp = (await opened.doc.getPage(n)).getViewport({ scale: 1 });
          if (vp.width !== first.width || vp.height !== first.height) {
            real[n - 1] = { width: vp.width, height: vp.height };
            differs = true;
          }
        }
        if (differs && !cancelled) setPdf((p) => (p && p.doc === opened.doc ? { ...p, sizes: real } : p));
        for (let n = 1; n <= opened.doc.numPages && !cancelled; n++) {
          if (!textCache.has(n)) textCache.set(n, await (await opened.doc.getPage(n)).getTextContent());
        }
      } catch (err) {
        if (!cancelled) console.warn('[Attachment] PDF page read failed:', err);
      }
    })().catch((err) => {
      if (cancelled) return;
      console.error('[Attachment] PDF preview failed:', err);
      setLoadError(tRef.current('email.attachments.failedPreview'));
    });
    return () => {
      cancelled = true;
      opened?.destroy?.();
    };
  }, [kind, cleanBase64]);

  // ---- text recognition ----
  // Latched only by the daemon's own "unsupported" answer, never by a failed call.
  const ocrUnsupported = useRef(false);
  const ocrRequested = useRef(new Set());
  const ocrChain = useRef(Promise.resolve());
  const recognizeRef = useRef(onRecognize);
  recognizeRef.current = onRecognize;
  const recognizeTextRef = useRef(recognizeText);
  recognizeTextRef.current = recognizeText;
  const visiblePages = useRef(new Set());
  const onVisibility = useCallback((number, visible) => {
    if (visible) visiblePages.current.add(number);
    else visiblePages.current.delete(number);
  }, []);

  /**
   * Queue one recognition (`key`: 'image' or a page number), one at a time. A job whose moment
   * has passed (recognition turned off, the page scrolled away) or that failed gives its key
   * back, so turning recognition on again or scrolling back asks again.
   */
  const runOcr = useCallback((key, job) => {
    setBusy((b) => b + 1);
    const forget = () => ocrRequested.current.delete(key);
    ocrChain.current = ocrChain.current
      .then(async () => {
        const stale = !alive.current || !recognizeTextRef.current || !recognizeRef.current
          || (typeof key === 'number' && !visiblePages.current.has(key));
        if (ocrUnsupported.current) return;
        if (stale) { forget(); return; }
        if (!(await job())) forget();
      })
      .catch((err) => {
        forget();
        console.warn('[Attachment] Text recognition failed:', err);
      })
      .finally(() => { if (alive.current) setBusy((b) => b - 1); });
  }, []);

  // The lines, or null: unsupported (latched) or failed (asked again later).
  const recognize = async (image, type) => {
    const result = await recognizeRef.current(image, type);
    if (result?.supported) return Array.isArray(result.lines) ? result.lines : [];
    if (result && result.reason !== 'failed') ocrUnsupported.current = true;
    return null;
  };

  // Layout effect: a small picture can load before a passive one runs, which would wipe its size.
  useLayoutEffect(() => {
    ocrRequested.current = new Set();
    setImageLines([]);
    setNatural(null);
  }, [cleanBase64]);

  useEffect(() => {
    // The decoded picture, not the file: see rasterizeForOcr.
    const img = imgRef.current;
    if (kind !== 'image' || !recognizeText || !onRecognize || !natural || !img) return;
    if (ocrRequested.current.has('image')) return;
    ocrRequested.current.add('image');
    const { width, height } = natural;
    runOcr('image', async () => {
      const canvas = rasterizeForOcr(img, width, height);
      let png;
      try { png = await canvasToBase64(canvas); } finally { freeCanvas(canvas); }
      const lines = await recognize(png, 'image/png');
      if (lines && alive.current) setImageLines(lines);
      return !!lines;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, recognizeText, onRecognize, natural, runOcr]);

  const doc = pdf?.doc;
  const onScanned = useCallback((number) => {
    if (!recognizeText || !recognizeRef.current || !doc || ocrRequested.current.has(number)) return;
    ocrRequested.current.add(number);
    runOcr(number, async () => {
      const page = await doc.getPage(number);
      const base = page.getViewport({ scale: 1 });
      const s = Math.min(2, Math.sqrt(OCR_MAX_PIXELS / Math.max(1, base.width * base.height)), OCR_MAX_SIDE / Math.max(1, base.width, base.height));
      const viewport = page.getViewport({ scale: s });
      const canvas = document.createElement('canvas');
      let png;
      try {
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        await page.render({ canvas, viewport }).promise;
        png = await canvasToBase64(canvas);
      } finally {
        freeCanvas(canvas);
      }
      const lines = await recognize(png, 'image/png');
      if (lines && alive.current) setOcrPages((m) => ({ ...m, [number]: lines }));
      return !!lines;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recognizeText, doc, runOcr]);

  // ---- copy ----
  // The PDF's text, as a string when every page's text is already read, else a promise of it.
  const pdfText = () => {
    const build = () => {
      const parts = [];
      for (let n = 1; n <= doc.numPages; n++) {
        const content = pdf.textCache.get(n);
        const own = hasOwnText(content) ? pageText(content) : (recognizeText ? linesText(ocrPages[n]) : '');
        if (own.trim()) parts.push(own.trim());
      }
      return parts.join('\n\n');
    };
    const missing = [];
    for (let n = 1; n <= doc.numPages; n++) if (!pdf.textCache.has(n)) missing.push(n);
    if (!missing.length) return build();
    return Promise.all(missing.map(async (n) => {
      pdf.textCache.set(n, await (await doc.getPage(n)).getTextContent());
    })).then(build);
  };
  const copyText = async () => {
    try {
      // WebKit lets the clipboard be written only inside the click: no await before it when the
      // text is at hand (it is read ahead on open), and a promise of the text when it is not.
      const text = kind === 'image' ? linesText(imageLines) : doc ? pdfText() : '';
      if (typeof text === 'string' || typeof ClipboardItem === 'undefined' || !navigator.clipboard.write) {
        await navigator.clipboard.writeText(await text);
      } else {
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((v) => new Blob([v], { type: 'text/plain' })) })]);
      }
      setCopied(true);
      setTimeout(() => { if (alive.current) setCopied(false); }, 1500);
    } catch (err) {
      console.warn('[Attachment] Copy text failed:', err);
    }
  };
  const canCopy = kind === 'image' ? recognizeText && imageLines.length > 0 : !!doc;

  // ---- render ----
  const shownError = error || loadError;
  const ready = kind === 'pdf' ? !!pdf : !!cleanBase64;
  const imageSrc = kind === 'image' && cleanBase64 ? `data:${mime};base64,${cleanBase64}` : null;

  const toolButton = 'inline-flex items-center justify-center min-w-8 min-h-8 p-1.5 rounded-lg text-mail-text-muted hover:text-mail-text hover:bg-mail-surface-hover transition-colors disabled:opacity-40';
  const pressed = 'bg-mail-surface-hover text-mail-text';

  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0 h-full">
      <div className="attachment-preview-header flex items-center gap-2 px-3 py-1.5 min-h-12 border-b border-mail-border bg-mail-bg shrink-0" data-tauri-drag-region>
        <div className="flex-1 min-w-0 truncate font-semibold text-mail-text" data-tauri-drag-region>{title}</div>
        <div className="flex items-center gap-0.5 shrink-0" role="toolbar" aria-label={t('email.attachments.viewer.tools')}>
          <button type="button" className={toolButton} onClick={() => zoomBy(1 / STEP)} disabled={!ready}
            title={t('email.attachments.viewer.zoomOut')} aria-label={t('email.attachments.viewer.zoomOut')} data-testid="attachment-viewer-zoom-out">
            <ZoomOut size={16} />
          </button>
          <button type="button" className={`${toolButton} text-xs tabular-nums w-12`} onClick={actualSize} disabled={!ready}
            title={t('email.attachments.viewer.actualSize')}
            aria-label={t('email.attachments.viewer.zoomLevel', { percent: Math.round(scale * 100) })}
            data-testid="attachment-viewer-percent">
            {`${Math.round(scale * 100)}%`}
          </button>
          <button type="button" className={toolButton} onClick={() => zoomBy(STEP)} disabled={!ready}
            title={t('email.attachments.viewer.zoomIn')} aria-label={t('email.attachments.viewer.zoomIn')} data-testid="attachment-viewer-zoom-in">
            <ZoomIn size={16} />
          </button>
          <button type="button" className={toolButton} onClick={fit} disabled={!ready}
            title={t('email.attachments.viewer.fit')} aria-label={t('email.attachments.viewer.fit')} data-testid="attachment-viewer-fit">
            <Maximize size={16} />
          </button>
          <span className="w-px h-5 bg-mail-border mx-1" aria-hidden="true" />
          <button type="button" className={`${toolButton} ${tool === 'select' ? pressed : ''}`} onClick={() => setTool('select')}
            aria-pressed={tool === 'select'} title={t('email.attachments.viewer.select')} aria-label={t('email.attachments.viewer.select')}
            data-testid="attachment-viewer-select">
            <TextCursor size={16} />
          </button>
          <button type="button" className={`${toolButton} ${tool === 'hand' ? pressed : ''}`} onClick={() => setTool('hand')}
            aria-pressed={tool === 'hand'} title={t('email.attachments.viewer.hand')} aria-label={t('email.attachments.viewer.hand')}
            data-testid="attachment-viewer-hand">
            <Hand size={16} />
          </button>
          {recognizeAvailable && onToggleRecognizeText && (
            <button type="button" className={`${toolButton} ${recognizeText ? pressed : ''}`}
              onClick={() => onToggleRecognizeText(!recognizeText)} aria-pressed={recognizeText}
              title={t('email.attachments.viewer.recognizeText')} aria-label={t('email.attachments.viewer.recognizeText')}
              data-testid="attachment-viewer-recognize">
              <ScanText size={16} />
            </button>
          )}
          {canCopy && (
            <button type="button" className={toolButton} onClick={copyText}
              title={t('email.attachments.viewer.copyText')} aria-label={t('email.attachments.viewer.copyText')}
              data-testid="attachment-viewer-copy-text">
              {copied ? <Check size={16} /> : <Copy size={16} />}
            </button>
          )}
        </div>
        {actions && <div className="flex items-center gap-1.5 shrink-0 pl-2 ml-1 border-l border-mail-border">{actions}</div>}
      </div>

      <div className="relative flex-1 min-h-0">
        <div
          ref={viewportRef}
          className={`attachment-viewer-viewport absolute inset-0 overflow-auto bg-mail-surface ${kind === 'pdf' ? '[scrollbar-gutter:stable]' : ''}`}
          data-testid="attachment-viewer-viewport"
          data-tool={effectiveTool}
          data-panning={panning || undefined}
          onMouseDown={onMouseDown}
        >
          {shownError ? (
            <div className="h-full flex items-center justify-center">
              <p className="text-sm text-mail-danger p-6" data-testid="attachment-viewer-error">{shownError}</p>
            </div>
          ) : !ready ? (
            <div className="h-full flex flex-col items-center justify-center gap-3">
              <div className="w-6 h-6 border-2 border-mail-accent border-t-transparent rounded-full animate-spin" />
              {/* A message kept only on the server is fetched first, which a slow provider can stretch to half a minute. */}
              {!cleanBase64 && <p className="text-sm text-mail-text-muted" role="status">{t('fonts.picker.downloading')}</p>}
            </div>
          ) : (
            <div className="flex min-w-full min-h-full w-max" style={{ padding: PAD }}>
              <div ref={stageRef} className="m-auto" data-testid="attachment-viewer-stage" data-scale={scale}>
                {kind === 'pdf' ? (
                  // The gap scales with the pages, so a zoom anchor deep in the document stays put.
                  <div className="flex flex-col items-center" style={{ gap: PAGE_GAP * scale }} data-testid="attachment-preview-pdf" aria-label={alt}>
                    {pdf.sizes.map((size, i) => (
                      <PdfPage key={i} doc={pdf.doc} TextLayer={pdf.TextLayer} number={i + 1} size={size}
                        scale={scale} renderScale={renderScale} viewportRef={viewportRef} textCache={pdf.textCache}
                        ocrLines={recognizeText ? ocrPages[i + 1] : null} onScanned={onScanned} onVisibility={onVisibility} />
                    ))}
                  </div>
                ) : (
                  <div className="relative" style={natural ? { width: natural.width * scale, height: natural.height * scale } : undefined}>
                    <img
                      ref={imgRef}
                      src={imageSrc}
                      alt={alt}
                      draggable={false}
                      className="block select-none"
                      style={natural ? { width: '100%', height: '100%' } : undefined}
                      onLoad={(e) => {
                        const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
                        if (width && height) setNatural({ width, height });
                      }}
                      data-testid="attachment-preview-image"
                    />
                    {recognizeText && imageLines.length > 0 && (
                      <OcrLayer lines={imageLines} width={(natural?.width ?? 0) * scale} height={(natural?.height ?? 0) * scale} />
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
        {busy > 0 && (
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-2 px-3 py-1.5 rounded-full bg-mail-bg border border-mail-border text-xs text-mail-text-muted pointer-events-none"
            role="status" data-testid="attachment-viewer-recognizing">
            <span className="w-3 h-3 border-2 border-mail-accent border-t-transparent rounded-full animate-spin" aria-hidden="true" />
            {t('email.attachments.viewer.recognizing')}
          </div>
        )}
      </div>
    </div>
  );
}
