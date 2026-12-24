import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Eye, Loader2, ShieldAlert, Trash2 } from 'lucide-react';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { Z } from '../ui/layers';
import { useT } from '../../i18n/index.js';
import { GOOGLE_FONT_CATEGORIES, searchGoogleFonts } from '../../utils/googleFonts';
import { searchNerdFonts } from '../../utils/nerdFonts';
import { downloadedFontStack } from '../../utils/downloadableFonts';
import {
  clearFontPreviews, downloadFont, fontStatus, previewFamily, previewFont, previewKey, refreshFonts, removeFont, useFontStore,
} from '../../services/fontService';
import { DesktopViewEnv } from './DesktopViewEnv';
import { FontSample } from './FontSample';

// Rows drawn at once: a catalogue is up to ~130 names, and a search narrows it.
const SHOWN = 60;

const CATEGORY_KEYS = {
  sans: 'fonts.category.sans',
  serif: 'fonts.category.serif',
  mono: 'fonts.category.mono',
  display: 'fonts.category.display',
  handwriting: 'fonts.category.handwriting',
};
// `name` is the provider's own and stays untranslated.
const PROVIDERS = {
  google: {
    name: 'Google Fonts', noteKey: 'settings.text.googleFontsNote', trackingKey: 'settings.text.googleFontsTracking',
    search: searchGoogleFonts, categories: GOOGLE_FONT_CATEGORIES, about: (font, t) => t(CATEGORY_KEYS[font.category]),
  },
  nerd: {
    name: 'Nerd Fonts', noteKey: 'settings.text.nerdFontsNote', trackingKey: 'settings.text.nerdFontsTracking',
    search: searchNerdFonts, categories: [], about: font => `${font.original} · ${font.license}`,
    // Mail, folder, search, star, paperclip, branch, terminal, Python: what these fonts add.
    icons: '\uf0e0 \uf07b \uf002 \uf005 \uf0c6 \ue725 \uf489 \ue73c',
  },
};
const ERROR_KEYS = { E_FONT_OFFLINE: 'fonts.error.offline' };
/**
 * Said wherever a font can be downloaded: the download goes to the provider,
 * which sees the address it comes from. No font file is fetched before a pick
 * or a preview.
 */
export function FontTrackingNote({ messageKey = 'settings.text.fontDownloadTracking' }) {
  const t = useT();
  return <p role="note" className="google-fonts-tracking-note">
    <ShieldAlert size={14} aria-hidden="true" />
    <span>{t(messageKey)}</span>
  </p>;
}

/** The message for a failed download's code. */
export const fontErrorText = (t, code) => t(ERROR_KEYS[code] || 'fonts.error.failed');

/**
 * `pick(family)` downloads the family when it is not downloaded yet, then
 * hands it to `apply`. The download runs in the daemon and never blocks:
 * its progress and any failure show in the store the picker renders, and a
 * failure is not an exception here.
 */
export function useFontChoice(apply) {
  return async family => {
    try {
      await downloadFont(family, 'settings');
    } catch {
      return;
    }
    apply(family);
  };
}

function FontRow({ font, testId, about, icons, status, previewStatus, previewed, onChoose, onPreview, onRemove }) {
  const t = useT();
  const ready = status.state === 'ready';
  // One line speaks for the row: the pick's own download or failure before the preview's.
  const [shown, retry] = ['downloading', 'failed'].includes(status.state) ? [status, onChoose] : [previewStatus, onPreview];
  const error = shown.state === 'failed' && fontErrorText(t, shown.errorCode);
  return (
    <li data-testid={testId} className="px-2 py-1.5 rounded-lg hover:bg-mail-surface-hover">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => onChoose(font.family)} className="flex-1 min-w-0 flex flex-col text-left">
          {/* Drawn in its own face once downloaded; the fallback until then. */}
          <span data-font-name className="truncate text-base text-mail-text" style={{ fontFamily: ready ? downloadedFontStack(font.family) : undefined }}>{font.family}</span>
          <span className="truncate text-xs text-mail-text-muted">{about}</span>
        </button>
        {shown.state === 'downloading' && (
          <span role="status" className="flex items-center gap-1 text-xs text-mail-text-muted">
            <Loader2 size={12} className="animate-spin" aria-hidden="true" />{t('fonts.picker.downloading')}
          </span>
        )}
        {error && (
          <span className="flex items-center gap-1 text-xs text-mail-danger">
            {error}
            <Button variant="link" size="xs" onClick={() => retry(font.family)}>{t('common.retry')}</Button>
          </span>
        )}
        {ready && <span className="flex items-center gap-1 text-xs text-mail-text-muted"><Check size={12} aria-hidden="true" />{t('fonts.picker.downloaded')}</span>}
        <Button variant={previewed ? 'accentTint' : 'ghost'} size="xs" aria-pressed={previewed} aria-label={t('fonts.picker.previewFamily', { family: font.family })}
          disabled={previewStatus.state === 'downloading'} onClick={() => onPreview(font.family)}>
          <Eye size={13} aria-hidden="true" />{t('fonts.picker.preview')}
        </Button>
        {ready && (
          <Button variant="ghost" size="xs" icon aria-label={t('fonts.picker.remove', { family: font.family })}
            title={t('fonts.picker.remove', { family: font.family })} onClick={() => onRemove(font.family)}>
            <Trash2 size={13} />
          </Button>
        )}
      </div>
      {previewed && <DesktopViewEnv>
        <div className="font-picker-sample">
          <FontSample stack={downloadedFontStack(font.family, previewFamily(font.family))}>
            {icons && <p className="font-picker-icons">{icons}</p>}
          </FontSample>
        </div>
      </DesktopViewEnv>}
    </li>
  );
}

/**
 * The fonts that can be downloaded: searchable, one provider at a time, browsed
 * with no network (the lists are bundled). Choosing a family downloads it once
 * through the daemon, then `onPick(family)`. Preview draws a message in it under
 * its row and installs nothing. `onChoose(family)` hears the click itself, so a
 * caller can keep showing a download the picker was closed on.
 * `onRemoved(family)` after a removal. `provider`: the one shown on opening, of
 * `providers`.
 */
export function FontPicker({ open, onClose, onPick, onChoose, onRemoved, providers = ['google', 'nerd'], provider: initial = 'google' }) {
  const t = useT();
  const [provider, setProvider] = useState(initial);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState(null);
  const [previewed, setPreviewed] = useState([]);
  const opened = useRef(0); // which opening this is: a preview that ends after a close is not shown
  const store = useFontStore();
  const pick = useFontChoice(family => onPick?.(family));
  const choose = family => { onChoose?.(family); return pick(family); };

  useEffect(() => {
    if (!open) return undefined;
    setProvider(initial);
    void refreshFonts();
    return () => { opened.current += 1; setPreviewed([]); clearFontPreviews(); };
    // The font in use may change provider while the picker is open: that must not switch the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const { noteKey, trackingKey, search, categories, about, icons } = PROVIDERS[provider];
  const matches = useMemo(() => search(query, category), [search, query, category]);
  const show = next => { setProvider(next); setCategory(null); };
  const remove = async family => {
    if (await removeFont(family)) onRemoved?.(family);
  };
  const preview = async family => {
    if (previewed.includes(family)) { setPreviewed(list => list.filter(f => f !== family)); return; }
    const opening = opened.current;
    try {
      await previewFont(family, 'settings');
    } catch {
      return; // its row says why
    }
    if (opening === opened.current) setPreviewed(list => (list.includes(family) ? list : [...list, family]));
  };

  return (
    <Dialog open={open} onClose={onClose} title={t('fonts.picker.title')} size="lg" portal z={Z.alert}
      description={t(noteKey)}>
      {providers.length > 1 && (
        <div className="review-segments flex flex-wrap gap-1" role="group" aria-label={t('fonts.picker.provider')}>
          {providers.map(id => (
            <Button key={id} variant={provider === id ? 'accentTint' : 'ghost'} size="sm" aria-pressed={provider === id} onClick={() => show(id)}>
              {PROVIDERS[id].name}
            </Button>
          ))}
        </div>
      )}
      <FontTrackingNote messageKey={trackingKey} />
      <input type="search" value={query} onChange={e => setQuery(e.target.value)} aria-label={t('fonts.picker.search')}
        placeholder={t('fonts.picker.search')} autoFocus
        className="w-full h-9 px-3 text-sm rounded-lg border border-mail-border bg-mail-bg text-mail-text outline-none focus:border-mail-accent" />
      {categories.length > 0 && (
        <div className="review-segments flex flex-wrap gap-1" role="group" aria-label={t('fonts.picker.categories')}>
          {[null, ...categories].map(cat => (
            <Button key={cat || 'all'} variant={category === cat ? 'accentTint' : 'ghost'} size="xs" aria-pressed={category === cat}
              onClick={() => setCategory(cat)}>
              {cat ? t(CATEGORY_KEYS[cat]) : t('fonts.picker.all')}
            </Button>
          ))}
        </div>
      )}
      <ul key={provider} className="max-h-80 overflow-y-auto -mx-2">
        {matches.slice(0, SHOWN).map(font => (
          <FontRow key={font.family} font={font} testId={`${provider}-font-${font.family}`} about={about(font, t)} icons={icons}
            status={fontStatus(store, font.family)} previewStatus={fontStatus(store, previewKey(font.family))} previewed={previewed.includes(font.family)}
            onChoose={choose} onPreview={preview} onRemove={remove} />
        ))}
      </ul>
      {matches.length === 0 && <p className="text-sm text-mail-text-muted">{t('fonts.picker.noMatch')}</p>}
      {matches.length > SHOWN && <p className="text-xs text-mail-text-muted">{t('fonts.picker.narrow')}</p>}
      <p className="text-xs text-mail-text-muted">{t('fonts.picker.previewNote')}</p>
    </Dialog>
  );
}
