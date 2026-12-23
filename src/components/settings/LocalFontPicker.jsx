import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Check } from 'lucide-react';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { Z } from '../ui/layers';
import { useT } from '../../i18n/index.js';
import { daemonCall } from '../../services/daemonClient';
import { DEFAULT_APP_FONT, fontStack, localFontId } from '../../utils/appFont';
import { DesktopViewEnv } from './DesktopViewEnv';
import { SAMPLE_DATE, SampleRows } from './views/PreviewViews';

// A card and the gap under it (.local-font in settings.css). Fixed, so a font
// with huge metrics cannot move the others.
const ROW = 117;
const SAMPLE = [{ id: 'nell', sender: 'Nell Okafor', subjectKey: 'settings.preview.subject', date: SAMPLE_DATE }];

// All but the previews is in the default font, whatever the app's: with a symbol or script font in
// use the names must still read, to get back out of it.
const LEGIBLE = { fontFamily: fontStack(DEFAULT_APP_FONT), '--app-font': fontStack(DEFAULT_APP_FONT) };

// Only the rows on screen exist, so only their fonts are loaded.
function LocalFontList({ families, current, onPick }) {
  const scroller = useRef(null);
  const rows = useVirtualizer({
    count: families.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW,
    overscan: 3,
    // Opens at the font in use.
    initialOffset: () => Math.max(0, families.indexOf(current)) * ROW,
  });
  return <div ref={scroller} className="local-font-list">
    <ul style={{ height: rows.getTotalSize(), position: 'relative' }}>
      {rows.getVirtualItems().map(({ index, start }) => {
        const family = families[index];
        const selected = family === current;
        const stack = fontStack(localFontId(family));
        return <li key={family} data-testid={`local-font-${family}`} className="local-font" style={{ transform: `translateY(${start}px)` }}>
          <div className="choice-card" data-selected={selected || undefined}>
            <div data-font-preview aria-hidden="true" className="local-font-preview" style={{ fontFamily: stack, '--app-font': stack }}>
              <SampleRows messages={SAMPLE} density="comfortable" previewLines={1} />
            </div>
            <button type="button" className="choice-card-button" aria-pressed={selected} onClick={() => onPick(family)}>
              <span className="truncate">{family}</span><Check size={14} aria-hidden="true" />
            </button>
          </div>
        </li>;
      })}
    </ul>
  </div>;
}

/**
 * The fonts installed on this computer, each previewed as a row of the message
 * list. The daemon reads the names each time it opens, so a font installed
 * meanwhile is there. `current`: the family in use, if it is one of these.
 */
export function LocalFontPicker({ open, current, onClose, onPick }) {
  const t = useT();
  const [families, setFamilies] = useState(null); // null: being read
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  const latest = useRef(0);

  const read = useCallback(async () => {
    const turn = ++latest.current;
    setFailed(false);
    let found = [];
    try { found = (await daemonCall('fonts.installed', {}))?.families || []; } catch { /* said below */ }
    if (turn !== latest.current) return;
    if (found.length) setFamilies(found);
    else setFailed(true);
  }, []);
  useEffect(() => {
    if (!open) return undefined;
    setQuery('');
    void read();
    return () => { latest.current += 1; };
  }, [open, read]);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (families || []).filter(family => family.toLowerCase().includes(needle));
  }, [families, query]);
  const listed = !failed && families !== null;
  const reading = !failed && families === null;

  return (
    <Dialog open={open} onClose={onClose} title={t('settings.text.localFontsHeading')} size="lg" portal z={Z.alert}
      description={t('fonts.local.note')} style={LEGIBLE}>
      <input type="search" value={query} onChange={e => setQuery(e.target.value)} aria-label={t('fonts.picker.search')}
        placeholder={t('fonts.picker.search')} autoFocus
        className="w-full h-9 px-3 text-sm rounded-lg border border-mail-border bg-mail-bg text-mail-text outline-none focus:border-mail-accent" />
      {failed && <p role="alert" className="flex items-center gap-1 text-sm text-mail-danger">{t('fonts.local.failed')}
        <Button variant="link" size="xs" onClick={() => void read()}>{t('common.retry')}</Button></p>}
      {reading && <p role="status" className="text-sm text-mail-text-muted">{t('fonts.local.loading')}</p>}
      {listed && matches.length === 0 && <p className="text-sm text-mail-text-muted">{t('fonts.picker.noMatch')}</p>}
      {/* Keyed by the search: new results start at the top. */}
      {listed && matches.length > 0 && <DesktopViewEnv><LocalFontList key={query} families={matches} current={current} onPick={onPick} /></DesktopViewEnv>}
    </Dialog>
  );
}
