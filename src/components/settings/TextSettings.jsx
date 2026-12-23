import React, { useEffect, useState } from 'react';
import { Loader2, Monitor, Type } from 'lucide-react';
import { useSettingsStore } from '../../stores/settingsStore';
import { Button } from '../ui/Button';
import { APP_FONTS, DEFAULT_APP_FONT, TEXT_SCALES, fontStack, localFamilyOf, localFontId } from '../../utils/appFont';
import { downloadedFamilyOf, downloadedFontId } from '../../utils/downloadableFonts';
import { findNerdFont } from '../../utils/nerdFonts';
import { refreshFonts, useFontStore } from '../../services/fontService';
import { FontPicker, FontTrackingNote, fontErrorText, useFontChoice } from './FontPicker';
import { LocalFontPicker } from './LocalFontPicker';
import { useT } from '../../i18n';
import { DesktopViewEnv } from './DesktopViewEnv';
import { FontOptionsView, TextSettingsView, TextSizeChoiceView } from './views/TextSettingsView';

// The downloaded families as font choices, the one in use among them even while it is missing.
// `missing`: that family, once the list has been read and does not hold it.
function useDownloadedFonts(value) {
  const installed = useFontStore(s => s.installed);
  const [listed, setListed] = useState(false);
  useEffect(() => { void refreshFonts().then(answer => setListed(!!answer)); }, []);
  const current = downloadedFamilyOf(value);
  const absent = current && !installed.includes(current) ? current : null;
  const families = absent ? [...installed, absent] : installed;
  return { downloaded: families.map(family => ({ id: downloadedFontId(family), family })), missing: listed ? absent : null };
}

/** Desktop's font choices: the bundled fonts and the downloaded families (fontService). */
export function FontOptions({ value, onChange }) {
  const { downloaded } = useDownloadedFonts(value);
  return <DesktopViewEnv>
    <FontOptionsView fonts={APP_FONTS} fontStack={fontStack} value={value} onChange={onChange} downloaded={downloaded} />
  </DesktopViewEnv>;
}

export function TextSizeChoice({ label, value, onChange }) {
  return <DesktopViewEnv><TextSizeChoiceView label={label} value={value} onChange={onChange} scales={TEXT_SCALES} /></DesktopViewEnv>;
}

export function TextSettings() {
  const t = useT();
  const appFont = useSettingsStore(s => s.appFont);
  const setAppFont = useSettingsStore(s => s.setAppFont);
  const textScale = useSettingsStore(s => s.textScale);
  const setTextScale = useSettingsStore(s => s.setTextScale);
  const [picking, setPicking] = useState(false);
  const [pickingLocal, setPickingLocal] = useState(false);
  const local = localFamilyOf(appFont);
  // The family last chosen in the picker: its download may outlive the
  // picker, so its progress or failure shows here too.
  const [chosen, setChosen] = useState(null);
  const progress = useFontStore(s => (chosen ? s.progress[chosen] : null));
  const errorCode = useFontStore(s => (chosen ? s.errors[chosen] : null));
  const use = family => {
    setAppFont(downloadedFontId(family));
    setPicking(false);
    setChosen(null);
  };
  const pick = useFontChoice(use);
  // Removing the font in use puts the default back rather than leave every
  // window drawing a fallback for a font that is gone.
  const removed = family => {
    if (useSettingsStore.getState().appFont === downloadedFontId(family)) setAppFont(DEFAULT_APP_FONT);
  };
  const { downloaded, missing } = useDownloadedFonts(appFont);
  return (
    <DesktopViewEnv>
      <TextSettingsView textScale={textScale} onTextScale={setTextScale} scales={TEXT_SCALES}
        fontOptions={{ fonts: APP_FONTS, fontStack, value: appFont, onChange: setAppFont, downloaded,
          local: local ? [{ id: appFont, family: local }] : [] }}
        moreFonts={<>
          <div className="mt-3 flex flex-col items-start gap-1">
            {/* The phone engine has no `fonts.installed`. */}
            {!import.meta.env.ARIA_PHONE && <Button variant="secondary" size="sm" onClick={() => setPickingLocal(true)}>
              <Monitor size={14} aria-hidden="true" />{t('settings.text.localFonts')}
            </Button>}
            <Button variant="secondary" size="sm" onClick={() => setPicking(true)}>
              <Type size={14} aria-hidden="true" />{t('settings.text.moreFonts')}
            </Button>
            <p className="text-xs text-mail-text-muted">{t('settings.text.moreFontsNote')}</p>
            <FontTrackingNote />
            {/* A font settings from another device named: here only once asked for. */}
            {missing && !(chosen && (progress || errorCode)) && (
              <p data-testid="font-download-status" role="status" className="flex items-center gap-1.5 text-xs text-mail-text-muted">
                <span className="font-medium">{missing}</span>
                <Button variant="link" size="xs" onClick={() => { setChosen(missing); void pick(missing); }}>{t('email.attachments.download')}</Button>
              </p>
            )}
            {chosen && (progress || errorCode) && (
              <p data-testid="font-download-status" role="status" className={`flex items-center gap-1.5 text-xs ${progress ? 'text-mail-text-muted' : 'text-mail-danger'}`}>
                {progress && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
                <span className="font-medium">{chosen}</span>
                <span>{progress ? t('fonts.picker.downloading') : fontErrorText(t, errorCode)}</span>
                {!progress && <Button variant="link" size="xs" onClick={() => void pick(chosen)}>{t('common.retry')}</Button>}
              </p>
            )}
          </div>
          <LocalFontPicker open={pickingLocal} current={local} onClose={() => setPickingLocal(false)}
            onPick={family => { setAppFont(localFontId(family)); setPickingLocal(false); }} />
          <FontPicker open={picking} provider={findNerdFont(downloadedFamilyOf(appFont)) ? 'nerd' : 'google'}
            onClose={() => setPicking(false)} onRemoved={removed} onChoose={setChosen} onPick={use} />
        </>} />
    </DesktopViewEnv>
  );
}
