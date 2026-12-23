import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader, ImagePlus, Minus, Plus, ExternalLink, PictureInPicture2, Sun, Moon, Palette, EyeOff } from 'lucide-react';
import { Button } from '../ui/Button';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { EXPORT_BODY, EXPORT_OPTIONS, EXPORT_PREVIEW } from './exportLayout';
import { useT } from '../../i18n/index.js';
import { useSettingsStore, DEFAULT_SOCIAL_EXPORT } from '../../stores/settingsStore';
import { buildSocialContent, buildSocialExport, chromeTheme } from '../../services/export/social/buildSocialExport';
import { composeSocialImage } from '../../services/export/social/composeSocialImage';
import { SIZE_PRESETS, MACOS_WINDOW_RADIUS, EMAIL_WIDTH, rangeMarkLeft, layoutSocial } from '../../services/export/social/socialLayout';
import { loadBrand } from '../../services/export/social/socialWatermark';
import { brandImageFromFile } from '../../services/export/social/brandImage';
import { contentPointAt, wordAt } from '../../services/export/social/wordHits';
import { GRADIENT_PRESETS, SOLID_PRESETS, DEFAULT_CUSTOM_STOPS, cssGradient } from '../../services/export/social/socialBackgrounds';
import { saveOneFile } from '../../services/export/exportSaver';
import { usePrivacyStore } from '../../stores/privacyStore';
import { useThemeStore } from '../../stores/themeStore';
import { useMailStore } from '../../stores/mailStore';
import { isSpamMessage } from '../../utils/spamFolder';

// The preview box before it is measured (and in the dialog, its height).
const PREVIEW_W = 360;
const PREVIEW_H = 420;
// Zoom is image pixels per screen pixel: 1 is the PNG's actual pixels.
const ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.5, 2, 3, 4];
// A step that moves visibly: from a fit of 32%, + goes to 50%, not 33%.
const nextZoom = (current, dir) => (dir > 0
  ? ZOOM_STEPS.find(z => z > current * 1.1) ?? ZOOM_STEPS.at(-1)
  : ZOOM_STEPS.findLast(z => z < current / 1.1) ?? ZOOM_STEPS[0]);
const dpr = () => (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
const SIZES = [
  { value: 'square', label: '1:1' },
  { value: 'portrait', label: '4:5' },
  { value: 'landscape', label: '16:9' },
  { value: 'story', label: '9:16' },
];
const RADIUS_MAX = 40;
// The Email width slider moves at once; the card re-renders once it rests.
const WIDTH_SETTLE_MS = 300;
// Rendered contents kept for re-composing. Each is a 2x canvas of the whole
// mail, and WebKit blanks canvases once their total passes its memory cap.
const CONTENT_CACHE_MAX = 4;
const remember = (map, key, value) => {
  map.delete(key);
  map.set(key, value);
  while (map.size > CONTENT_CACHE_MAX) map.delete(map.keys().next().value);
};
// The words clicked on the preview as a stable string: the cache key, and "did they change".
const marksKey = (marks) => JSON.stringify(Object.entries(marks).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const CHECKERBOARD = 'repeating-conic-gradient(#d4d4d8 0% 25%, #ffffff 0% 50%) 50% / 12px 12px';

// A compact one-of-a-few row: the settings SegmentedChoice is a 48px tab row.
function Chips({ label, options, value, onChange }) {
  return (
    <div role="group" aria-label={label} className="review-segments flex flex-wrap gap-1.5">
      {options.map(o => (
        <button key={o.value} type="button" aria-pressed={value === o.value} disabled={o.disabled}
          onClick={() => onChange(o.value)}
          className={`px-2.5 py-1 rounded-md border text-xs transition-colors disabled:opacity-40 disabled:cursor-not-allowed
            ${value === o.value ? 'border-mail-accent bg-mail-accent-tint text-mail-text' : 'border-mail-border text-mail-text-muted hover:border-mail-accent/50'}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// The reader's sun/moon (OriginalThemeToggle's a11y: a stable "Dark" name,
// aria-pressed, a title saying what a click switches to), on a surface of its
// own so it reads over any picture.
function MailThemeToggle({ dark, onToggle }) {
  const t = useT();
  const Icon = dark ? Sun : Moon;
  return (
    <button type="button" data-testid="social-mail-theme" aria-pressed={dark} aria-label={t('emailActionBar.dark')}
      title={dark ? t('emailActionBar.light') : t('emailActionBar.dark')} onClick={onToggle}
      className="rounded-md border border-mail-border bg-mail-surface p-1.5 text-mail-text-muted transition-colors hover:bg-mail-surface-hover hover:text-mail-text">
      <Icon size={14} aria-hidden="true" />
    </button>
  );
}

// The preview's tool: on, a click on a word redacts or reveals it; off, a click does nothing.
function RedactToolToggle({ on, onToggle }) {
  const t = useT();
  return (
    <button type="button" data-testid="social-redact-tool" aria-pressed={on} aria-label={t('export.social.redactTool')}
      title={t('export.social.redactTool')} onClick={onToggle}
      className={`rounded-md border p-1.5 transition-colors ${on ? 'border-mail-accent bg-mail-accent-tint text-mail-text' : 'border-mail-border bg-mail-surface text-mail-text-muted hover:bg-mail-surface-hover hover:text-mail-text'}`}>
      <EyeOff size={14} aria-hidden="true" />
    </button>
  );
}

function Swatch({ label, selected, style, onClick, children }) {
  return (
    <button type="button" aria-label={label} aria-pressed={selected} onClick={onClick} style={style}
      className={`h-7 w-7 rounded-md border flex items-center justify-center
        ${selected ? 'ring-2 ring-mail-accent ring-offset-1 ring-offset-mail-surface border-transparent' : 'border-mail-border'}`}>
      {children}
    </button>
  );
}

function Field({ label, children }) {
  return (
    <div className="space-y-1.5">
      <span className="block text-xs font-medium text-mail-text-muted">{label}</span>
      {children}
    </div>
  );
}

// The full image's size in pixels, without composing it.
const fullSize = (content, prefs) => {
  const L = layoutSocial({ contentW: content.width, contentH: content.height, size: SIZE_PRESETS[prefs.size] ?? null, padding: prefs.padding, chrome: prefs.chrome });
  return { w: L.canvasW, h: L.canvasH };
};

// The preview box's inner size, followed as the dialog or the window resizes.
function useBoxSize(ref) {
  const [size, setSize] = useState({ w: PREVIEW_W, h: PREVIEW_H });
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setSize({ w: width, h: height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}

// In the app the panel renders and saves here; a detached window hands both to its owner.
const localSource = (message) => ({
  buildContent: (options) => buildSocialContent(message, options),
  save: (options) => buildSocialExport({ message, options }),
});

const sameBackground = (a, b) => a?.type === b?.type && (a.type !== 'gradient' && a.type !== 'solid' ? true : a.id === b.id);

/**
 * The "Social" format of the export dialog: one message as a styled PNG,
 * either a card on a background or the app window with the message open.
 *
 * The content is rendered once per (content, redact, themes) and cached;
 * every style change re-composes from the cache. The style is remembered in
 * settings; redaction is on every time the panel opens (and cannot be turned
 * off while privacy mode is on), and an own image is never stored. Like the
 * app, there are two themes: Appearance (Light/Dark, the app's own theme until
 * one is picked) paints the window frame and, on a card, the header block, and
 * shoots the app window; Mail is the message body (the card's, or the reader's
 * in the app window), following the Appearance until the sun/moon on the
 * preview picks one.
 *
 * The preview zooms (Fit, actual pixels, steps between). `onPopOut` offers the
 * panel in the export window (ExportWindow), handing over the per-open
 * choices; there `detached` fills the window, `source` asks the main window to
 * render and `onPopIn` brings it back. `initial` carries those choices across.
 * `headerSlot` is an element at the top right of the dialog or the window that
 * the Open in window / Back to app button is portaled into (it reads the
 * panel's own choices and busy state); null while that element mounts, and
 * left out, the button sits in the footer.
 *
 * With the Redact tool on (it starts on), a click on a word of the preview marks
 * it: a masked word is shown, a readable one hidden, everywhere it appears
 * (`marks`, `{ [wordKey]: 'show' | 'hide' }`, per open like redact, never
 * stored). The card or the app window is rebuilt with the marks once the clicks
 * settle; until then the old picture stays up. With the tool off a click does
 * nothing.
 * ponytail: `account` and `mailbox` are accepted for parity with the other
 * formats but unused: a social card carries no export footer.
 */
export function SocialExportPanel({ message, onDone, source, detached = false, initial, onPrefsChange, onPopOut, onPopIn, headerSlot, fill = false }) {
  // Detached or in a dialog that fills the window: the preview takes the room.
  const filled = detached || fill;
  const t = useT();
  const saved = useSettingsStore(s => s.socialExport);
  const setSocialExport = useSettingsStore(s => s.setSocialExport);
  const persistPrefs = onPrefsChange ?? setSocialExport;
  const src = useMemo(() => source ?? localSource(message), [source, message]);
  // Seeded once: the panel owns its style while open and writes through.
  const [prefs, setPrefs] = useState(() => ({ ...DEFAULT_SOCIAL_EXPORT, ...saved, ...initial?.prefs }));
  const [redact, setRedact] = useState(() => initial?.redact ?? true);
  // Per open, like redact: a spam message names its sender, anything else does not.
  const [revealSender, setRevealSender] = useState(() => initial?.revealSender ?? isSpamMessage(message, useMailStore.getState()));
  const [marks, setMarks] = useState(() => initial?.marks ?? {});
  const [tool, setTool] = useState(() => initial?.tool ?? true);
  // The marks the card was last asked for: they settle like the Email width.
  const [renderMarks, setRenderMarks] = useState(marks);
  const [zoom, setZoom] = useState('fit');
  const boxRef = useRef(null);
  const box = useBoxSize(boxRef);
  // Privacy mode on: a social image never shows anyone, whatever the checkbox said.
  const privacyOn = usePrivacyStore(s => s.enabled);
  const redacting = redact || privacyOn;
  const appTheme = useThemeStore(s => s.theme);
  const [ownImage, setOwnImage] = useState(null); // { type: 'image', image }, in memory only
  const [imageActive, setImageActive] = useState(false);
  const [content, setContent] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [watermark, setWatermark] = useState(null);
  const previewRef = useRef(null);
  const brandInput = useRef(null);
  const request = useRef(0);
  const cache = useRef(new Map());

  // Appearance: the frame, the card's header block, the app window's shot.
  // Mail: the message body on the card and in the app window's reader, the
  // Appearance's twin until picked (the reader's `emailThemeOverride ?? theme`).
  const theme = prefs.appTheme ?? appTheme;
  const mailTheme = prefs.mailTheme ?? theme;
  const frameTheme = chromeTheme(prefs.content, theme);
  const isCard = prefs.content === 'card';
  const width = prefs.width ?? EMAIL_WIDTH.default;
  // The width the card is rendered (and saved) at, behind the slider.
  const [renderWidth, setRenderWidth] = useState(width);
  useEffect(() => {
    if (width === renderWidth) return undefined;
    const timer = setTimeout(() => setRenderWidth(width), WIDTH_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [width]);
  const cardWidth = isCard ? renderWidth : null;
  useEffect(() => {
    if (marksKey(marks) === marksKey(renderMarks)) return undefined;
    const timer = setTimeout(() => setRenderMarks(marks), WIDTH_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [marks]);
  const wordMarks = Object.keys(renderMarks).length ? renderMarks : null;
  const markKey = wordMarks ? marksKey(wordMarks) : '';
  const marksSettling = marksKey(marks) !== marksKey(renderMarks);
  const baseKey = useRef('');
  const background = imageActive && ownImage ? ownImage : prefs.background;

  const update = (patch) => {
    setPrefs(p => ({ ...p, ...patch }));
    persistPrefs?.(patch);
  };
  const pickBackground = (bg) => { setImageActive(false); update({ background: bg }); };

  // An own image is a decoded bitmap: the app's CSP admits no blob: URLs.
  useEffect(() => () => ownImage?.image?.close?.(), [ownImage]);
  const pickImage = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const image = await createImageBitmap(file);
      setOwnImage({ type: 'image', image });
      setImageActive(true);
    } catch {
      setNotice(t('export.dialog.messageCouldExported'));
    }
  };

  useEffect(() => { cache.current = new Map(); }, [message]);

  // The preview carries the brand Save puts on (the lockup, an own picture or
  // nothing), once it has decoded. Not part of the content: no re-render.
  const brand = prefs.brand ?? 'default';
  const brandImage = prefs.brandImage ?? null;
  useEffect(() => {
    let live = true;
    loadBrand({ brand, brandImage }).then((mark) => { if (live) setWatermark(mark); });
    return () => { live = false; };
  }, [brand, brandImage]);
  const pickBrand = (value) => {
    if (value === 'image' && !brandImage) brandInput.current?.click();
    else update({ brand: value });
  };
  const pickBrandImage = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      update({ brand: 'image', brandImage: await brandImageFromFile(file) });
    } catch {
      setNotice(t('export.dialog.messageCouldExported'));
    }
  };

  // The boxes (and the reveal) are part of the picture: a different choice is a different render.
  const reveal = redacting && revealSender;
  const details = prefs.senderDetails === true;
  const withLinks = isCard && prefs.links === true;
  const hideTo = prefs.hideTo === true;
  const foldQuotes = isCard && prefs.foldQuotes === true;

  useEffect(() => {
    const base = `${prefs.content}|${redacting}|${theme}|${mailTheme}|rv${reveal ? 1 : 0}|sd${details ? 1 : 0}|ln${withLinks ? 1 : 0}|ht${hideTo ? 1 : 0}|fq${foldQuotes ? 1 : 0}|w${cardWidth ?? ''}`;
    const key = `${base}|mk${markKey}`;
    const sameBase = baseKey.current === base;
    baseKey.current = base;
    const id = ++request.current;
    const hit = cache.current.get(key);
    if (hit) { remember(cache.current, key, hit); setContent(hit); setLoading(false); return; }
    // The old content goes now: an unredacted canvas must not stay painted
    // while the redacted one builds (privacy mode turned on mid-preview), nor
    // one that shows a sender after Show sender was turned off. Only a click on
    // a word keeps it: the same card, one word apart, and Save waits for the new one.
    if (!sameBase) setContent(null);
    setLoading(true);
    setNotice(null);
    src.buildContent({
      content: prefs.content, redact: redacting, theme, mailTheme,
      ...(isCard ? { width: cardWidth } : {}),
      ...(reveal ? { revealSender: true } : {}),
      ...(details ? { senderDetails: true } : {}),
      ...(withLinks ? { links: true } : {}),
      ...(hideTo ? { hideTo: true } : {}),
      ...(foldQuotes ? { foldQuotes: true } : {}),
      ...(wordMarks ? { marks: wordMarks } : {}),
    })
      .then((canvas) => {
        remember(cache.current, key, canvas);
        if (request.current === id) setContent(canvas);
      })
      .catch((err) => {
        if (request.current !== id) return;
        setContent(null);
        setNotice(err?.code === 'not-open' ? t('export.social.openInApp') : t('export.dialog.messageCouldExported'));
      })
      .finally(() => { if (request.current === id) setLoading(false); });
  }, [src, prefs.content, redacting, theme, mailTheme, reveal, details, withLinks, hideTo, foldQuotes, cardWidth, markKey]);

  // Fit never enlarges past actual pixels: a small image would only blur.
  const full = content ? fullSize(content, prefs) : null;
  const fitZoom = full ? Math.min(1, (box.w / full.w) * dpr(), (box.h / full.h) * dpr()) : 1;
  const zoomLevel = zoom === 'fit' ? fitZoom : zoom;

  // The preview composes at the size it is shown (screen pixels), never the
  // full image unless zoomed to it: a 2160x3840 story per slider step is waste.
  useEffect(() => {
    if (!content || !full) return;
    const ratio = dpr();
    // Down, not to nearest: a fitted canvas 1px over the box shows a scrollbar,
    // which shrinks the box, which re-fits, which hides it again.
    const cssW = Math.max(1, Math.floor((full.w * zoomLevel) / ratio + 1e-6));
    const cssH = Math.max(1, Math.floor((full.h * zoomLevel) / ratio + 1e-6));
    const out = composeSocialImage({
      content, size: SIZE_PRESETS[prefs.size] ?? null, background,
      padding: prefs.padding, radius: prefs.radius, shadow: prefs.shadow, chrome: prefs.chrome,
      theme: frameTheme, maxSize: { w: cssW * ratio, h: cssH * ratio }, watermark,
    });
    const canvas = previewRef.current;
    if (!canvas || !out.width || !out.height) return;
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    canvas.width = out.width;
    canvas.height = out.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(out, 0, 0, canvas.width, canvas.height);
  }, [content, full?.w, full?.h, zoomLevel, prefs.size, prefs.padding, prefs.radius, prefs.shadow, prefs.chrome, prefs.content, background, frameTheme, watermark]);

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      // The width the preview was rendered at, not one the slider is still settling on.
      const result = await src.save({ ...prefs, width: renderWidth, background, redact: redacting, appTheme: theme, mailTheme, revealSender: reveal, ...(wordMarks ? { marks: wordMarks } : {}) }, content);
      if (!result.ok) {
        setNotice(result.reason === 'premium' ? t('export.dialog.exportPremiumFeature') : t('export.dialog.messageCouldExported'));
        return;
      }
      const written = await saveOneFile(result.file, t('common.export'));
      if (written) onDone?.();
    } catch (err) {
      setNotice(t('export.dialog.exportFailed', { err: err.message || err }));
    } finally {
      setBusy(false);
    }
  };

  const customStops = prefs.background.type === 'custom' && prefs.background.stops?.length >= 2
    ? prefs.background.stops : DEFAULT_CUSTOM_STOPS;
  const themeOptions = useMemo(() => [{ value: 'light', label: t('settings.colors.light') }, { value: 'dark', label: t('settings.colors.dark') }], [t]);
  const sizeOptions = useMemo(() => [{ value: 'auto', label: t('export.social.sizeAuto') }, ...SIZES], [t]);
  // A swatch's accessible name. Literal keys, so the catalog check sees each.
  const names = useMemo(() => ({
    sunset: t('export.social.swatch.sunset'), ocean: t('export.social.swatch.ocean'),
    aurora: t('export.social.swatch.aurora'), candy: t('export.social.swatch.candy'),
    lime: t('export.social.swatch.lime'), peach: t('export.social.swatch.peach'),
    violet: t('export.social.swatch.violet'), ember: t('export.social.swatch.ember'),
    mint: t('export.social.swatch.mint'), midnight: t('export.social.swatch.midnight'),
    white: t('export.social.swatch.white'), black: t('export.social.swatch.black'),
    graphite: t('export.social.swatch.graphite'), cream: t('export.social.swatch.cream'),
    sky: t('export.social.swatch.sky'), blush: t('export.social.swatch.blush'),
  }), [t]);

  // The word under a pointer on the preview, from the hit map the card carries.
  const wordUnder = (e) => {
    if (!tool || !content?.mvWords?.length || !full) return null;
    const box = e.currentTarget.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const layout = layoutSocial({ contentW: content.width, contentH: content.height, size: SIZE_PRESETS[prefs.size] ?? null, padding: prefs.padding, chrome: prefs.chrome });
    return wordAt(content.mvWords, contentPointAt({ x: e.clientX - box.left, y: e.clientY - box.top, shown: { w: box.width, h: box.height }, full, layout }));
  };
  const clickWord = (e) => {
    const word = wordUnder(e);
    if (word) setMarks(m => ({ ...m, [word.k]: word.on ? 'show' : 'hide' }));
  };
  const hasWords = content?.mvWords?.length > 0;
  const zoomButton = 'h-7 min-w-7 px-1.5 rounded-md border border-mail-border text-xs text-mail-text-muted hover:text-mail-text hover:border-mail-accent/50 flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed';
  const preview = (
    <div className={`gap-2 ${filled ? EXPORT_PREVIEW : 'flex flex-col min-w-0'}`}>
      {/* The sun/moon sits outside the scrolling box, so it stays put while a zoomed preview scrolls. */}
      <div className={`relative ${filled ? 'flex-1 min-h-0 flex flex-col' : ''}`}>
        {/* margin:auto, not flex centering: a centered box clips the top and left of a zoomed preview. */}
        <div ref={boxRef} className={`flex overflow-auto rounded-xl bg-mail-bg border border-mail-border p-2
          ${filled ? 'flex-1 min-h-0' : 'h-[436px]'}`}>
          {loading && !content ? <Loader size={18} className="m-auto animate-spin text-mail-text-muted" /> : (
            <canvas ref={previewRef} role="img" aria-label={t('export.social.preview')}
              onClick={clickWord} onMouseMove={(e) => { e.currentTarget.style.cursor = wordUnder(e) ? 'pointer' : ''; }}
              className="m-auto shrink-0 rounded-md" style={background.type === 'transparent' ? { background: CHECKERBOARD } : undefined} />
          )}
        </div>
        <div className="absolute top-2 left-2">
          <RedactToolToggle on={tool} onToggle={() => setTool(v => !v)} />
        </div>
        <div className="absolute top-2 right-2">
          <MailThemeToggle dark={mailTheme === 'dark'} onToggle={() => update({ mailTheme: mailTheme === 'dark' ? 'light' : 'dark' })} />
        </div>
      </div>
      <div role="group" aria-label={t('export.social.zoom')} className="flex items-center gap-1.5">
        <button type="button" className={zoomButton} aria-label={t('export.social.zoomOut')} title={t('export.social.zoomOut')}
          disabled={!content || zoomLevel <= ZOOM_STEPS[0] + 0.001} onClick={() => setZoom(nextZoom(zoomLevel, -1))}>
          <Minus size={14} aria-hidden="true" />
        </button>
        <span className="w-11 text-center text-xs tabular-nums text-mail-text-muted" role="status">{Math.round(zoomLevel * 100)}%</span>
        <button type="button" className={zoomButton} aria-label={t('export.social.zoomIn')} title={t('export.social.zoomIn')}
          disabled={!content || zoomLevel >= ZOOM_STEPS.at(-1) - 0.001} onClick={() => setZoom(nextZoom(zoomLevel, 1))}>
          <Plus size={14} aria-hidden="true" />
        </button>
        <button type="button" className={zoomButton} aria-pressed={zoom === 'fit'} disabled={!content} onClick={() => setZoom('fit')}>
          {t('export.social.zoomFit')}
        </button>
        <button type="button" className={zoomButton} aria-pressed={zoom === 1} aria-label={t('export.social.zoomActualAria')}
          disabled={!content} onClick={() => setZoom(1)}>
          {t('export.social.zoomActual')}
        </button>
      </div>
      {hasWords && tool && <p className="text-xs text-mail-text-muted">{t('export.social.clickHint')}</p>}
      {Object.keys(marks).length > 0 && (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setMarks({})}>{t('export.social.marksReset')}</Button>
        </div>
      )}
    </div>
  );

  const handOff = onPopOut ?? onPopIn;
  const windowButton = handOff && (
    <Button variant="ghost" size="sm" className={headerSlot ? '' : 'mr-auto'} disabled={busy}
      onClick={() => handOff({ redact, revealSender, prefs, ...(Object.keys(marks).length ? { marks } : {}), ...(tool ? {} : { tool: false }) })}>
      {onPopOut ? <ExternalLink size={14} aria-hidden="true" /> : <PictureInPicture2 size={14} aria-hidden="true" />}
      {onPopOut ? t('export.social.popOut') : t('export.social.popIn')}
    </Button>
  );

  return (
    <>
      {headerSlot && windowButton && createPortal(windowButton, headerSlot)}
      <div className={filled
        ? EXPORT_BODY
        : 'grid grid-cols-1 sm:grid-cols-[minmax(0,360px)_minmax(0,1fr)] gap-5'}>
        {preview}

        <div className={`space-y-3 ${filled ? `${EXPORT_OPTIONS} px-1` : 'min-w-0'}`}>
          <Field label={t('export.social.content')}>
            <Chips label={t('export.social.content')} value={prefs.content} onChange={v => update({ content: v })}
              options={[{ value: 'card', label: t('export.social.contentCard') }, { value: 'app', label: t('export.social.contentApp') }]} />
          </Field>

          <Field label={t('export.social.appearance')}>
            <Chips label={t('export.social.appearance')} value={theme} onChange={v => update({ appTheme: v })} options={themeOptions} />
          </Field>

          <Field label={t('export.social.emailTheme')}>
            <Chips label={t('export.social.emailTheme')} value={mailTheme} onChange={v => update({ mailTheme: v })} options={themeOptions} />
          </Field>

          <Field label={t('export.social.size')}>
            <Chips label={t('export.social.size')} value={prefs.size} onChange={v => update({ size: v })} options={sizeOptions} />
          </Field>

          <Field label={t('export.social.background')}>
            <div className="flex flex-wrap gap-1.5 p-1 -m-1">
              {GRADIENT_PRESETS.map(g => (
                <Swatch key={g.id} label={names[g.id]} style={{ background: cssGradient(g.stops, g.angle) }}
                  selected={!imageActive && sameBackground(prefs.background, { type: 'gradient', id: g.id })}
                  onClick={() => pickBackground({ type: 'gradient', id: g.id })} />
              ))}
              {SOLID_PRESETS.map(s => (
                <Swatch key={s.id} label={names[s.id]} style={{ background: s.color }}
                  selected={!imageActive && sameBackground(prefs.background, { type: 'solid', id: s.id })}
                  onClick={() => pickBackground({ type: 'solid', id: s.id })} />
              ))}
              <Swatch label={t('export.social.custom')} style={{ background: cssGradient(customStops, 45) }}
                selected={!imageActive && prefs.background.type === 'custom'}
                onClick={() => pickBackground({ type: 'custom', stops: customStops })}>
                <Palette size={14} aria-hidden="true" className="text-white drop-shadow" />
              </Swatch>
              <Swatch label={t('export.social.transparent')} style={{ background: CHECKERBOARD }}
                selected={!imageActive && prefs.background.type === 'transparent'}
                onClick={() => pickBackground({ type: 'transparent' })} />
              <label title={t('export.social.image')}
                className={`h-7 w-7 rounded-md border flex items-center justify-center cursor-pointer text-mail-text-muted hover:text-mail-text
                  ${imageActive ? 'ring-2 ring-mail-accent ring-offset-1 ring-offset-mail-surface border-transparent' : 'border-mail-border'}`}>
                <ImagePlus size={14} aria-hidden="true" />
                <input type="file" accept="image/*" className="sr-only" aria-label={t('export.social.image')} onChange={pickImage} />
              </label>
            </div>
            {!imageActive && prefs.background.type === 'custom' && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-xs text-mail-text-muted">
                <span className="font-medium">{t('export.social.custom')}</span>
                <label className="flex items-center gap-1.5">
                  {t('export.social.customFrom')}
                  <input type="color" value={customStops[0]}
                    onChange={e => update({ background: { type: 'custom', stops: [e.target.value, customStops[1]] } })} />
                </label>
                <label className="flex items-center gap-1.5">
                  {t('export.social.customTo')}
                  <input type="color" value={customStops[1]}
                    onChange={e => update({ background: { type: 'custom', stops: [customStops[0], e.target.value] } })} />
                </label>
              </div>
            )}
          </Field>

          <Field label={t('export.social.brand')}>
            <Chips label={t('export.social.brand')} value={brand} onChange={pickBrand}
              options={[
                { value: 'default', label: t('export.social.brandDefault') },
                { value: 'none', label: t('export.social.brandNone') },
                { value: 'image', label: t('export.social.brandImage') },
              ]} />
            <input ref={brandInput} type="file" accept="image/*" className="sr-only" tabIndex={-1}
              aria-label={t('export.social.brandImagePick')} onChange={pickBrandImage} />
          </Field>

          {isCard && (
            <label className="block space-y-1">
              <span className="flex justify-between text-xs font-medium text-mail-text-muted">
                <span>{t('export.social.width')}</span><span>{`${width}px`}</span>
              </span>
              <input type="range" min={EMAIL_WIDTH.min} max={EMAIL_WIDTH.max} step={EMAIL_WIDTH.step} value={width} className="w-full"
                aria-label={t('export.social.width')} onChange={e => update({ width: Number(e.target.value) })} />
            </label>
          )}

          <label className="block space-y-1">
            <span className="flex justify-between text-xs font-medium text-mail-text-muted">
              <span>{t('export.social.padding')}</span><span>{prefs.padding}</span>
            </span>
            <input type="range" min="0" max="160" step="4" value={prefs.padding} className="w-full"
              aria-label={t('export.social.padding')} onChange={e => update({ padding: Number(e.target.value) })} />
          </label>

          <div className="space-y-1">
            <span className="flex justify-between text-xs font-medium text-mail-text-muted">
              <span>{t('export.social.radius')}</span><span>{prefs.radius}</span>
            </span>
            <input type="range" min="0" max={RADIUS_MAX} step="1" value={prefs.radius} className="w-full"
              aria-label={t('export.social.radius')} onChange={e => update({ radius: Number(e.target.value) })} />
            {/* Our own mark: WKWebView draws no <datalist> ticks. */}
            <div className="relative h-6">
              <button type="button" aria-label={t('export.social.radiusMacosAria')} onClick={() => update({ radius: MACOS_WINDOW_RADIUS })}
                style={{ left: rangeMarkLeft(MACOS_WINDOW_RADIUS, 0, RADIUS_MAX) }}
                className="absolute top-0 -translate-x-1/2 flex flex-col items-center text-[10px] leading-tight text-mail-text-muted hover:text-mail-text">
                <span aria-hidden="true" className="block w-px h-1.5 bg-mail-text-muted" />
                <span aria-hidden="true">{t('export.social.radiusMacos')}</span>
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-sm text-mail-text">{t('export.social.shadow')}</span>
            <ToggleSwitch active={prefs.shadow} label={t('export.social.shadow')} onClick={() => update({ shadow: !prefs.shadow })} />
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm text-mail-text">{t('export.social.chrome')}</span>
            <ToggleSwitch active={prefs.chrome} label={t('export.social.chrome')} onClick={() => update({ chrome: !prefs.chrome })} />
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm text-mail-text">{t('export.social.senderDetails')}</span>
            <ToggleSwitch active={details} label={t('export.social.senderDetails')} onClick={() => update({ senderDetails: !details })} />
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm text-mail-text">{t('export.social.hideTo')}</span>
            <ToggleSwitch active={hideTo} label={t('export.social.hideTo')} onClick={() => update({ hideTo: !hideTo })} />
          </div>
          {/* The app window shows the reader, folds and all. */}
          {isCard && (
            <div className="flex items-center justify-between">
              <span className="text-sm text-mail-text">{t('util.iframeQuoteFolding.hideQuotedText')}</span>
              <ToggleSwitch active={foldQuotes} label={t('util.iframeQuoteFolding.hideQuotedText')} onClick={() => update({ foldQuotes: !foldQuotes })} />
            </div>
          )}
          {/* The reader already marks a risky link in the body, so the app window has no list. */}
          {isCard && (
            <div className="flex items-center justify-between">
              <span className="text-sm text-mail-text">{t('export.social.links')}</span>
              <ToggleSwitch active={withLinks} label={t('export.social.links')} onClick={() => update({ links: !withLinks })} />
            </div>
          )}

          <label className={`flex items-start gap-2 ${privacyOn ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
            <input type="checkbox" checked={redacting} disabled={privacyOn} onChange={e => setRedact(e.target.checked)} className="mt-0.5" />
            <span>
              <span className="block text-sm text-mail-text">{t('export.dialog.redactLabel')}</span>
              {privacyOn && <span className="block text-xs text-mail-text-muted">{t('export.social.redactForced')}</span>}
            </span>
          </label>

          {redacting && (
            <div className="flex items-start justify-between gap-3">
              <span>
                <span className="block text-sm text-mail-text">{t('export.social.revealSender')}</span>
                <span className="block text-xs text-mail-text-muted">{t('export.social.revealSenderHint')}</span>
              </span>
              <ToggleSwitch active={revealSender} label={t('export.social.revealSender')} onClick={() => setRevealSender(v => !v)} />
            </div>
          )}
        </div>
      </div>

      {notice && <p className="text-xs text-mail-danger">{notice}</p>}

      <div className="flex items-center justify-end gap-2">
        {headerSlot === undefined && windowButton}
        <Button variant="ghost" size="sm" onClick={onDone} disabled={busy}>{detached ? t('common.close') : t('common.cancel')}</Button>
        <Button variant="primary" size="sm" onClick={save} disabled={busy || loading || !content || (marksSettling || (isCard && width !== renderWidth))}>
          {busy && <Loader size={14} className="animate-spin" />}{t('export.social.save')}
        </Button>
      </div>
    </>
  );
}
